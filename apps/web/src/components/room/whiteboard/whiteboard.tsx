'use client'

import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import {
  Box,
  CollaboratorHintOverlayUtil,
  createShapeId,
  createUserId,
  DefaultCursor,
  defaultOverlayUtils,
  EASINGS,
  getUserPreferences,
  setUserPreferences,
  stopEventPropagation,
  Tldraw,
  useEditor,
  useValue,
  type Editor,
  type TLAssetStore,
  type TLCursorProps,
  type TLComponents,
  type TLRecord,
  type TLShapeId,
  type TLTheme,
} from 'tldraw'
import { TLRemoteSyncError, TLSyncErrorCloseEventReason, useSync } from '@tldraw/sync'
import 'tldraw/tldraw.css'
import { ArrowUp, Loader2, Quote, RotateCw, Sparkles } from 'lucide-react'
import { LIMITS, NOTE_COLOR, noteShapeKey } from '@openroom/shared'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { AGENT_URL, askClaude, signInAgain } from '@/lib/use-room'
import { cn } from '@/lib/utils'
import { useFocus, type BoardTarget } from '../focus'
import { BoardChrome } from './chrome'
import { BoardGlow } from './glow'
import { ClaudeMarker } from './marker'

/**
 * The shared whiteboard: one tldraw sync room per meeting, served by the agent
 * (apps/agent/src/canvas). Everyone in the meeting edits the same canvas live,
 * and Claude is just another collaborator on it: its own cursor and name, its
 * own selection, a "thinking…" bubble. It draws the notes, clusters, diagram,
 * options and timeline as ordinary shapes that anyone can drag, edit or delete.
 * Around the canvas sits the shadcn chrome (chrome.tsx).
 *
 * In this browser:
 *   - the camera follows Claude (tldraw's own "follow user") unless you're
 *     looking around, typing or drawing
 *   - hovering a sticky lights up its words in the transcript (and back)
 *   - select anything and ask Claude about it, or jump to where it was said
 */

export const CLAUDE = createUserId('claude')
/** The whiteboard socket, on this same origin (next.config.ts forwards /sync to the agent). */
const syncUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync`

/** The sticky Claude drew for a note (the agent's plan names it the same way). */
export const noteShapeId = (noteId: string) => createShapeId(noteShapeKey(noteId))

/** How the whiteboard socket is doing, for the header's "Reconnecting…" badge. */
export type BoardState = 'loading' | 'online' | 'offline' | 'error'

type Ctx = { roomId: string; askable: boolean; name: string; marker: ClaudeMarker }
const WhiteboardContext = createContext<Ctx | null>(null)
const useWhiteboard = () => useContext(WhiteboardContext)!

/** What the board takes as images: the agent checks the same (apps/agent/src/room/assets.ts). */
// module constants: tldraw rebuilds the editor when these props change identity
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
const NO_VIDEO: string[] = []
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

/**
 * Images people drop on the board are uploaded to the agent and the document
 * keeps only their URL, so a screenshot isn't copied into every save and every
 * sync. Boards from before this keep their data URLs, which still render.
 */
const assetStore = (roomId: string): TLAssetStore => ({
  upload: async (_asset, file, abortSignal) => {
    const res = await fetch(`${AGENT_URL}/rooms/${roomId}/assets`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
      signal: abortSignal,
    })
    if (res.status === 401) signInAgain()
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `Upload failed (${res.status})`)
    const { file: name } = (await res.json()) as { file: string }
    return { src: `${AGENT_URL}/rooms/${roomId}/assets/${name}` }
  },
  resolve: asset => asset.props.src,
})

type WhiteboardProps = {
  roomId: string
  ended: boolean
  /** show "Ask Claude" (not once the meeting ended) */
  askable: boolean
  /** your name, on your cursor */
  name: string
  /** what Claude is doing right now ("Thinking", "Drawing"), or null */
  working: string | null
  onState: (state: BoardState) => void
}

export default function Whiteboard({ roomId, ended, askable, name, working, onState }: WhiteboardProps) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const marker = useRef(new ClaudeMarker()).current
  const focus = useFocus()
  const assets = useMemo(() => assetStore(roomId), [roomId])
  const store = useSync({ uri: `${syncUrl()}/connect/${roomId}`, assets })
  const empty = useValue('empty', () => !editor?.getCurrentPageShapes().length, [editor])
  const state: BoardState =
    store.status === 'synced-remote' ? store.connectionStatus : store.status === 'error' ? 'error' : 'loading'

  useEffect(() => onState(state), [state, onState])

  // your cursor carries your name (tldraw keeps it in its user preferences)
  useEffect(() => {
    const prefs = getUserPreferences()
    if ((prefs.name ?? '') !== name) setUserPreferences({ ...prefs, name })
  }, [name])

  // opening the board mid-meeting: show everything; after that, follow Claude
  useAutoFollow(editor, focus)

  // let the rest of the page point at things on the board
  useEffect(() => {
    if (!editor) return
    focus.boardApi.current = {
      reveal: t => {
        const bounds = boundsOf(editor, idsFor(editor, t))
        if (!bounds) return
        focus.touchBoard()
        editor.stopFollowingUser()
        cameraTo(editor, bounds)
        marker.point(bounds)
      },
      rectOf: noteId => {
        const b = editor.getShapePageBounds(noteShapeId(noteId))
        if (!b) return null
        const tl = editor.pageToScreen(b.point)
        const z = editor.getZoomLevel()
        return new DOMRect(tl.x, tl.y, b.w * z, b.h * z)
      },
    }
    return () => {
      focus.boardApi.current = null
    }
  }, [editor, focus, marker])

  // pointer, wheel and keys on the board pause following Claude for a while
  const touch = () => focus.touchBoard()

  return (
    <WhiteboardContext.Provider value={{ roomId, askable, name, marker }}>
      <main
        className="@container relative isolate min-h-0 min-w-0 flex-1 overflow-hidden bg-paper"
        onWheelCapture={touch}
        onPointerDownCapture={touch}
        onKeyDownCapture={touch}
      >
        {store.status === 'error' ? (
          <SyncError error={store.error} />
        ) : store.status === 'loading' ? (
          <div className="canvas-dots absolute inset-0" />
        ) : (
          <div className="openroom-canvas absolute inset-0">
            <Tldraw
              store={store.store}
              licenseKey={process.env.NEXT_PUBLIC_TLDRAW_LICENSE_KEY}
              hideUi
              colorScheme="light"
              maxAssetSize={MAX_IMAGE_BYTES}
              maxImageDimension={4096}
              acceptedImageMimeTypes={IMAGE_TYPES}
              acceptedVideoMimeTypes={NO_VIDEO}
              components={components}
              overlayUtils={OVERLAYS}
              onMount={ed => {
                setupEditor(ed)
                setEditor(ed)
                // handy in the console while developing
                if (process.env.NODE_ENV === 'development') Object.assign(window, { editor: ed })
                return linkToTranscript(ed, focus)
              }}
            />
          </div>
        )}
        <BoardGlow active={!!working} />
        {editor && store.status === 'synced-remote' && (
          <BoardChrome
            editor={editor}
            ended={ended}
            empty={empty}
            working={working}
            ask={askable ? { roomId, name } : undefined}
          />
        )}
      </main>
    </WhiteboardContext.Provider>
  )
}

/** The socket gave up for good: say why, and what to do. */
function SyncError({ error }: { error: Error }) {
  const reason = error instanceof TLRemoteSyncError ? error.reason : null
  const expired = reason === TLSyncErrorCloseEventReason.NOT_AUTHENTICATED
  const gone = reason === TLSyncErrorCloseEventReason.NOT_FOUND
  return (
    <Empty className="absolute inset-0">
      <EmptyHeader>
        <EmptyTitle>{expired ? 'Your session expired' : gone ? 'This board is gone' : 'Couldn’t reach the whiteboard'}</EmptyTitle>
        <EmptyDescription>
          {expired
            ? 'Sign in again to keep working on the board.'
            : gone
              ? 'The meeting may have been deleted.'
              : 'The server may be restarting. Reload in a moment.'}
        </EmptyDescription>
      </EmptyHeader>
      {!gone && (
        <Button onClick={() => (expired ? signInAgain() : location.reload())}>
          {expired ? 'Sign in again' : <><RotateCw /> Reload</>}
        </Button>
      )}
    </Empty>
  )
}

/**
 * Follow Claude around the board, the way you'd follow a colleague in any
 * multiplayer canvas. Panning or zooming stops it (tldraw does that); it picks
 * up again the next time Claude moves, unless you touched the board in the last
 * few seconds, are typing in or drawing a shape, or turned follow off.
 */
function useAutoFollow(editor: Editor | null, focus: ReturnType<typeof useFocus>) {
  // Read `focus` through an effect event: its value changes on every tab
  // switch and hover, and re-running the effect would fit the whole board
  // again, undoing a reveal that is still animating.
  const following = useEffectEvent(() => focus.following())
  useEffect(() => {
    if (!editor) return

    // once per editor: the whole board, as soon as it has shapes
    let fitted = false
    const fitOnce = () => {
      if (fitted || !editor.getCurrentPageShapes().length) return
      fitted = true
      fitAll(editor, false)
    }
    fitOnce()
    const offDocument = editor.store.listen(fitOnce, { scope: 'document' })

    // Claude moves its camera to whatever it draws: go along, if you're free
    const offPresence = editor.store.listen(
      ({ changes }) => {
        const moved = Object.values(changes.updated).some(([from, to]) => !sameCamera(claudeCamera(from), claudeCamera(to)))
        if (!moved || !following()) return
        if (editor.getInstanceState().followingUserId === CLAUDE) return
        if (editor.getEditingShapeId() || !editor.isIn('select.idle')) return
        editor.startFollowingUser(CLAUDE)
      },
      { scope: 'presence', source: 'remote' },
    )
    return () => {
      offDocument()
      offPresence()
    }
  }, [editor])
}

const claudeCamera = (r: TLRecord) => (r.typeName === 'instance_presence' && r.userId === CLAUDE ? r.camera : null)
const sameCamera = (a: ReturnType<typeof claudeCamera>, b: ReturnType<typeof claudeCamera>) =>
  a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z)

// ── editor setup ────────────────────────────────────────────────────────────

const SANS = 'var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif'

/** The canvas in openroom's theme: Geist, soft sticky colours, a dotted grid. */
function setupEditor(editor: Editor) {
  const base = editor.getCurrentTheme()
  const light = base.colors.light
  const note = (k: keyof typeof light, fill: string) => {
    const c = light[k]
    return typeof c === 'object' ? { ...c, noteFill: fill, noteText: '#1f1e1c' } : c
  }
  const theme: TLTheme = {
    ...base,
    fonts: { ...base.fonts, sans: { fontFamily: SANS } },
    colors: {
      ...base.colors,
      light: {
        ...light,
        background: '#f8f7f4',
        text: '#1f1e1c',
        // the sticky colours Claude uses, painted as paper (NOTE_COLOR in @openroom/shared)
        ...Object.fromEntries(Object.values(NOTE_COLOR).map(c => [c.tldraw, note(c.tldraw, c.paper)])),
        blue: { ...light.blue, solid: '#3a3834', semi: '#f1efea', frameHeadingStroke: '#3a3834', frameText: '#1f1e1c' },
      } as TLTheme['colors']['light'],
    },
  }
  editor.updateTheme(theme)
  editor.updateInstanceState({ isGridMode: true })
}

/** The transcript line a shape came from (Claude's shapes carry their segment ids). */
function sourceOf(editor: Editor, id: TLShapeId | null) {
  const segs = id ? editor.getShape(id)?.meta.segmentIds : undefined
  return Array.isArray(segs) && typeof segs[0] === 'string' ? segs[0] : null
}

/** Hovering or selecting something on the board points at where it was said in the transcript. */
function linkToTranscript(editor: Editor, focus: ReturnType<typeof useFocus>) {
  let hovered: string | null = null
  let selected: string | null = null
  return editor.store.listen(
    () => {
      const h = editor.getHoveredShapeId()
      if (h !== hovered) {
        hovered = h
        const meta = h ? editor.getShape(h)?.meta : undefined
        const segs = Array.isArray(meta?.segmentIds) ? (meta.segmentIds as string[]) : null
        focus.setFocus(segs ? { segmentIds: segs, noteId: (meta?.noteId as string) || undefined } : null)
      }
      const s = editor.getOnlySelectedShapeId()
      if (s !== selected) {
        selected = s
        const source = sourceOf(editor, s)
        if (source) focus.revealSegment(source)
      }
    },
    { scope: 'session' },
  )
}

// ── camera ──────────────────────────────────────────────────────────────────

function boundsOf(editor: Editor, ids: TLShapeId[]) {
  const boxes = ids.map(id => editor.getShapePageBounds(id)).filter((b): b is Box => !!b)
  return boxes.length ? Box.Common(boxes) : null
}

/** Shape ids for refs (note ids, node ids, cluster ids…) or a whole region. */
function idsFor(editor: Editor, t: BoardTarget): TLShapeId[] {
  // Claude's shapes: `byClaude`, or `or` on boards saved before the rename
  const shapes = editor.getCurrentPageShapes().filter(s => s.meta.byClaude || s.meta.or)
  const refs = new Set(t.refs ?? [])
  if (refs.size) {
    const exact = shapes.filter(s => typeof s.meta.ref === 'string' && refs.has(s.meta.ref) && s.type !== 'arrow')
    if (exact.length) return exact.map(s => s.id)
    const frames = shapes.filter(s => s.type === 'frame' && (s.meta.refs as string[] | undefined)?.some(r => refs.has(r)))
    if (frames.length) return frames.map(s => s.id)
  }
  if (t.target) return shapes.filter(s => s.type === 'frame' && s.meta.target === t.target).map(s => s.id)
  return []
}

/** Leave space for the frame captions and the floating bottom controls. */
const CHROME_TOP = 20

/** Move the camera so `b` fills the free area (above the toolbar). */
function cameraTo(editor: Editor, b: Box, opts: { maxZoom?: number; animate?: boolean; margin?: number } = {}) {
  const { maxZoom = 1, animate = true, margin = 48 } = opts
  const vp = editor.getViewportScreenBounds()
  const freeW = vp.w - margin * 2
  const controls = vp.w < 680 ? 160 : vp.w < 890 ? 104 : 72
  const freeH = vp.h - CHROME_TOP - controls - margin * 2
  const z = Math.max(0.1, Math.min(maxZoom, freeW / b.w, freeH / b.h))
  // camera x/y: page point shown at the screen's top-left is (-x, -y)
  const left = (vp.w / z - b.w) / 2
  const top = (CHROME_TOP + margin) / z + (freeH / z - b.h) / 2
  editor.setCamera(
    { x: -b.x + left, y: -b.y + top, z },
    animate ? { animation: { duration: 800, easing: EASINGS.easeInOutCubic } } : undefined,
  )
}

export function fitAll(editor: Editor, animate = true) {
  const b = editor.getCurrentPageBounds()
  if (b) cameraTo(editor, b, { animate, margin: 32 })
}

// ── in front of the canvas ──────────────────────────────────────────────────

/** Claude's presence color (apps/agent/src/canvas/presence.ts) */
const CLAUDE_COLOR = '#d97757'

/**
 * Claude has no cursor on the board: the glowing edge and the orbit in the
 * toolbar show it's working. Its presence still carries its camera, for
 * "Follow Claude".
 */
function Cursor(props: TLCursorProps) {
  return props.userId === CLAUDE ? null : <DefaultCursor {...props} />
}

/** nor the arrow at the edge pointing to its cursor when it's off screen */
class HintsWithoutClaude extends CollaboratorHintOverlayUtil {
  override getOverlays() {
    return super.getOverlays().filter(o => o.props.color !== CLAUDE_COLOR)
  }
}
const OVERLAYS = defaultOverlayUtils.map(u => (u === CollaboratorHintOverlayUtil ? HintsWithoutClaude : u))

const components: TLComponents = {
  CollaboratorCursor: Cursor,
  InFrontOfTheCanvas: () => (
    <>
      <SourceRing />
      <RevealRing />
      <SelectionTools />
    </>
  ),
}

/** The outline shows for this long, fading out at the end. */
const RING_MS = 2000

/** "Show me on the board" from the transcript or the outcomes: a short outline around it. */
function RevealRing() {
  const editor = useEditor()
  const { marker } = useWhiteboard()
  const ring = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let raf = 0
    // runs only while the outline shows, then stops and forgets the target
    const tick = () => {
      const t = marker.target
      const el = ring.current
      if (!t || !el) return
      const age = performance.now() - marker.pointedAt
      if (age > RING_MS) {
        el.style.opacity = '0'
        marker.target = null
        return
      }
      const a = editor.pageToViewport(t.point)
      const z = editor.getZoomLevel()
      const pad = 10
      Object.assign(el.style, {
        transform: `translate(${a.x - pad}px, ${a.y - pad}px)`,
        width: `${t.w * z + pad * 2}px`,
        height: `${t.h * z + pad * 2}px`,
        opacity: String(age < RING_MS - 600 ? 1 : (RING_MS - age) / 600),
      })
      raf = requestAnimationFrame(tick)
    }
    marker.onPoint = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(tick)
    }
    return () => {
      cancelAnimationFrame(raf)
      marker.onPoint = null
    }
  }, [editor, marker])

  return (
    <div className="pointer-events-none absolute inset-0 z-[300] overflow-hidden">
      <div ref={ring} className="absolute top-0 left-0 rounded-xl border-2 border-claude opacity-0" />
    </div>
  )
}

/** Hovering words in the transcript outlines their sticky. */
function SourceRing() {
  const editor = useEditor()
  const { focus } = useFocus()
  const id = focus?.noteId ? noteShapeId(focus.noteId) : null
  const rect = useValue(
    'source ring',
    () => {
      if (!id) return null
      const b = editor.getShapePageBounds(id)
      if (!b) return null
      const p = editor.pageToViewport(b.point)
      const z = editor.getZoomLevel()
      return { x: p.x, y: p.y, w: b.w * z, h: b.h * z }
    },
    [editor, id],
  )
  if (!rect) return null
  return (
    <div
      className="pointer-events-none absolute z-[290] rounded-lg border-2 border-dashed border-claude"
      style={{ left: rect.x - 6, top: rect.y - 6, width: rect.w + 12, height: rect.h + 12 }}
    />
  )
}

/** What a selected shape says, as text for Claude: its description and current text, capped. */
function describe(editor: Editor, id: TLShapeId) {
  const s = editor.getShape(id)
  if (!s) return id
  const own = editor.getShapeUtil(s).getText(s)?.trim()
  const desc = typeof s.meta.desc === 'string' ? s.meta.desc : `${s.type} someone drew`
  const text = own && !desc.includes(own) ? `${desc}: ${own}` : desc
  return text.length > LIMITS.selectionItem ? `${text.slice(0, LIMITS.selectionItem - 1)}…` : text
}

/**
 * Next to the selection: "Ask Claude about this" (while the meeting is live),
 * and "Show source" for Claude's shapes: opens the transcript at the words it
 * came from (the panel is closed by default on small screens).
 */
function SelectionTools() {
  const editor = useEditor()
  const { roomId, askable, name } = useWhiteboard()
  const { revealSegment } = useFocus()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState('')

  const ids = useValue('selection', () => editor.getSelectedShapeIds(), [editor])
  const idle = useValue('idle', () => editor.isIn('select.idle'), [editor])
  const source = useValue('selection source', () => sourceOf(editor, editor.getOnlySelectedShapeId()), [editor])
  const at = useValue(
    'selection bounds',
    () => {
      const b = editor.getSelectionScreenBounds()
      if (!b) return null
      const c = editor.getContainer().getBoundingClientRect()
      return { x: b.midX - c.left, y: b.minY - c.top, width: c.width }
    },
    [editor],
  )
  const key = ids.join(',')
  // biome-ignore lint/correctness/useExhaustiveDependencies: key is the trigger: a new selection starts a fresh ask
  useEffect(() => {
    setOpen(false)
    setText('')
    setSent(false)
    setError('')
  }, [key])

  if (!ids.length || !at || (!idle && !open) || (!askable && !source)) return null

  const tooMany = ids.length > LIMITS.selectionItems
  const halfWidth = Math.min(open ? 180 : 130, at.width / 2 - 8)
  const left = Math.max(halfWidth + 8, Math.min(at.width - halfWidth - 8, at.x))

  const send = async () => {
    const q = text.trim()
    if (!q || sending || tooMany) return
    setSending(true)
    setError('')
    try {
      await askClaude(roomId, { text: q, from: name, selection: ids.map(id => describe(editor, id)) })
      setSent(true)
      setOpen(false)
      setText('')
    } catch (err) {
      // keep the question: fix or retry
      setError(err instanceof Error ? err.message : 'Couldn’t send. Try again.')
    } finally {
      setSending(false)
    }
  }

  return (
    <div
      className="pointer-events-auto absolute z-[400] -translate-x-1/2 -translate-y-full pb-3"
      style={{ left, top: Math.max(60, at.y) }}
      onPointerDown={stopEventPropagation}
      onWheel={stopEventPropagation}
    >
      {open ? (
        <form
          style={{ width: halfWidth * 2 }}
          className="animate-rise flex flex-col gap-1 rounded-xl border bg-background p-1 pl-3 shadow-md"
          onSubmit={e => {
            e.preventDefault()
            void send()
          }}
        >
          <div className="flex items-center gap-1">
            <Sparkles className="size-4 shrink-0 text-claude" />
            <Input
              autoFocus
              aria-label="Ask about the selection"
              value={text}
              maxLength={LIMITS.ask}
              onChange={e => {
                setText(e.target.value)
                setError('')
              }}
              onKeyDown={e => {
                e.stopPropagation()
                if (e.key === 'Escape') setOpen(false)
              }}
              placeholder={ids.length > 1 ? `Tell Claude what to change in these ${ids.length}…` : 'Tell Claude what to change…'}
              className="h-8 border-0 bg-transparent px-1 shadow-none focus-visible:ring-0 dark:bg-transparent"
            />
            <Button
              type="submit"
              size="icon-sm"
              disabled={!text.trim() || sending}
              aria-label={error ? 'Retry' : 'Ask Claude'}
            >
              {sending ? <Loader2 className="animate-spin" /> : error ? <RotateCw /> : <ArrowUp />}
            </Button>
          </div>
          {error && (
            <p role="alert" className="px-1 pb-1 text-xs text-destructive">
              {error}
            </p>
          )}
        </form>
      ) : (
        <div className="flex items-center gap-1.5">
          {askable && (
            <Button
              variant="outline"
              size="sm"
              disabled={tooMany}
              className={cn('animate-rise gap-1.5 rounded-full shadow-sm', sent && 'text-muted-foreground')}
              onClick={() => setOpen(true)}
            >
              <Sparkles className="text-claude" />
              {tooMany
                ? `Select up to ${LIMITS.selectionItems} to ask`
                : sent
                  ? 'Asked Claude'
                  : 'Ask Claude about this'}
            </Button>
          )}
          {source && (
            <Button
              variant="outline"
              size="sm"
              className="animate-rise gap-1.5 rounded-full shadow-sm"
              onClick={() => revealSegment(source, { open: true })}
            >
              <Quote /> Show source
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
