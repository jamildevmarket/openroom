'use client'

import { useEffect, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import type { Note, Room } from '@openroom/shared'
import { FileText, PanelsTopLeft } from 'lucide-react'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { liveNotes } from '@/lib/format'
import { useName } from '@/lib/name'
import { useRoom } from '@/lib/use-room'
import { cn } from '@/lib/utils'
import { BoardSummary } from './board-summary'
import { CaptureBar } from './capture-bar'
import { FocusProvider, useFocus, type BoardApi } from './focus'
import { MeetingNotes } from './meeting-notes'
import { NameDialog } from './name-dialog'
import { RoomHeader } from './room-header'
import { TranscriptPanel } from './transcript-panel'
import type { BoardState } from './whiteboard/whiteboard'

// tldraw needs the browser
const Whiteboard = dynamic(() => import('./whiteboard/whiteboard'), {
  ssr: false,
  loading: () => <div className="canvas-dots flex-1" />,
})

export function RoomView({ roomId }: { roomId: string }) {
  const { room, online, gone } = useRoom(roomId)
  if (gone) {
    return (
      <Empty className="canvas-dots min-h-dvh">
        <EmptyHeader>
          <EmptyTitle>{gone === 'deleted' ? 'This meeting was deleted' : 'Board unavailable'}</EmptyTitle>
          <EmptyDescription>
            {gone === 'deleted'
              ? 'Someone deleted it from the workspace. Its notes and board are gone.'
              : 'Check the link or find a saved meeting in your workspace.'}
          </EmptyDescription>
        </EmptyHeader>
        <Button asChild>
          <Link href="/">Back to meetings</Link>
        </Button>
      </Empty>
    )
  }
  if (!room) {
    return (
      <div className="flex h-dvh flex-col" role="status" aria-label="Opening board…">
        <div className="border-b p-4">
          <Skeleton className="h-8 w-64" />
        </div>
        <div className="flex min-h-0 flex-1">
          <div className="canvas-dots flex-1" />
          <div className="hidden w-100 flex-col gap-6 border-l p-5 lg:flex">
            <Skeleton className="h-6 w-32" />
            <Skeleton className="h-20" />
            <Skeleton className="h-28" />
          </div>
        </div>
      </div>
    )
  }
  return <Workspace room={room} online={online} />
}

type Artifact = 'board' | 'notes'
type Feed = 'transcript' | 'claude'

const narrow = () => window.matchMedia('(max-width: 1023px)').matches

// Mounted only after the browser receives its first room snapshot.
function Workspace({ room, online }: { room: Room; online: boolean }) {
  const [panelOpen, setPanelOpen] = useState(() => !narrow())
  const [artifact, setArtifact] = useState<Artifact>('board')
  const [feed, setFeed] = useState<Feed>('transcript')
  const [board, setBoard] = useState<BoardState>('loading')
  const [renaming, setRenaming] = useState(false)
  const name = useName()
  // what had keyboard focus before "Show source" opened the panel
  const opener = useRef<HTMLElement | null>(null)

  // no asking Claude once the meeting is over, or in a scripted replay
  const askable = room.status !== 'ended' && room.agent !== 'scripted'
  const notes = liveNotes(room.notes)

  function ask() {
    setPanelOpen(true)
    setFeed('claude')
    requestAnimationFrame(() => document.getElementById('meeting-ask')?.focus())
  }

  function showTranscript(open: boolean) {
    setFeed('transcript')
    if (open && !panelOpen) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      setPanelOpen(true)
    }
  }

  function closePanel() {
    setPanelOpen(false)
    const back = opener.current
    opener.current = null
    if (back?.isConnected) requestAnimationFrame(() => back.focus())
  }

  return (
    <FocusProvider
      showBoard={() => {
        setArtifact('board')
        if (narrow()) setPanelOpen(false)
      }}
      showTranscript={showTranscript}
    >
      <div className="flex h-dvh flex-col overflow-hidden">
        <RoomHeader
          room={room}
          reconnecting={!online || board === 'offline'}
          panelOpen={panelOpen}
          togglePanel={() => (panelOpen ? closePanel() : setPanelOpen(true))}
          rename={() => setRenaming(true)}
        />
        {/* no bot in the call: this device captures the audio */}
        {room.source === 'device' && room.status !== 'ended' && <CaptureBar roomId={room.id} name={name ?? ''} />}
        <div className="relative flex min-h-0 flex-1">
          <Tabs
            value={artifact}
            onValueChange={v => setArtifact(v === 'notes' ? 'notes' : 'board')}
            className="min-w-0 flex-1 gap-0"
          >
            <div className="flex h-14 shrink-0 items-center gap-3 border-b px-3 sm:px-5">
              <TabsList aria-label="Meeting views">
                <TabsTrigger value="board">
                  <PanelsTopLeft />
                  Board
                </TabsTrigger>
                <TabsTrigger value="notes">
                  <FileText />
                  Notes
                </TabsTrigger>
              </TabsList>
              <BoardSummary topics={room.board.topics} current={room.board.currentTopicId} notes={notes} />
            </div>
            <div className="relative isolate min-h-0 flex-1">
              <TabsContent
                value="board"
                forceMount
                className="absolute inset-0 flex data-[state=inactive]:invisible data-[state=inactive]:flex data-[state=inactive]:opacity-0"
              >
                <Whiteboard
                  roomId={room.id}
                  ended={room.status === 'ended'}
                  askable={askable}
                  name={name ?? ''}
                  onAsk={ask}
                  onState={setBoard}
                />
              </TabsContent>
              <TabsContent value="notes" className="absolute inset-0 overflow-y-auto bg-background">
                <MeetingNotes room={room} notes={notes} />
              </TabsContent>
            </div>
          </Tabs>
          {/* biome-ignore lint/a11y/noStaticElementInteractions: catches Escape from the controls inside, to close the panel on narrow screens */}
          <div
            id="conversation"
            className={cn(
              'absolute inset-y-0 right-0 z-20 flex w-full max-w-100 shrink-0 lg:static lg:w-[clamp(22rem,28vw,25rem)]',
              !panelOpen && 'hidden',
            )}
            onKeyDown={e => {
              if (e.key === 'Escape' && narrow()) closePanel()
            }}
          >
            <TranscriptPanel
              room={room}
              notes={notes}
              askable={askable}
              name={name ?? ''}
              visible={panelOpen}
              feed={feed}
              setFeed={setFeed}
              onClose={closePanel}
            />
          </div>
        </div>
        {/* only when the board and the transcript are side by side */}
        {panelOpen && !narrow() && artifact === 'board' && feed === 'transcript' && <FlyingQuotes notes={notes} />}
      </div>
      <NameDialog
        open={name === null || renaming}
        current={name ?? ''}
        onDone={() => setRenaming(false)}
      />
    </FocusProvider>
  )
}

/**
 * When a new note lands, its quote lifts off the transcript and flies to its
 * sticky on the whiteboard (tracking the sticky while the camera moves).
 * Notes already there when the page loaded don't fly.
 */
function FlyingQuotes({ notes }: { notes: Note[] }) {
  const seen = useRef<Set<string> | null>(null)
  const { boardApi } = useFocus()

  useEffect(() => {
    if (seen.current === null) {
      seen.current = new Set(notes.map(n => n.id))
      return
    }
    const known = seen.current
    const fresh = notes.filter(n => !known.has(n.id))
    for (const n of fresh) known.add(n.id)
    if (!fresh.length || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    requestAnimationFrame(() => {
      for (const [i, n] of fresh.entries()) setTimeout(() => fly(n, boardApi.current), i * 160)
    })
  }, [notes, boardApi])

  return null
}

function fly(note: Note, board: BoardApi | null, tries = 0) {
  const from = document.querySelector(`[data-quote-note="${note.id}"]`)
  if (!from || !board) return
  const a = from.getBoundingClientRect()
  if (!a.width) return
  // the sticky arrives over the sync socket a moment after the note: wait for it
  if (!board.rectOf(note.id)) {
    if (tries < 40) setTimeout(() => fly(note, board, tries + 1), 25)
    return
  }

  const ghost = document.createElement('div')
  ghost.textContent = note.quote
  Object.assign(ghost.style, {
    position: 'fixed',
    left: '0px',
    top: '0px',
    maxWidth: '360px',
    zIndex: '50',
    pointerEvents: 'none',
    padding: '4px 10px',
    borderRadius: '8px',
    border: '1px solid var(--border)',
    background: 'var(--background)',
    boxShadow: '0 4px 16px -4px oklch(0 0 0 / 0.12)',
    color: 'var(--foreground)',
    font: '500 14px/1.4 var(--font-sans)',
    textDecoration: 'underline 1.5px var(--claude)',
    textUnderlineOffset: '4px',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    willChange: 'transform, opacity',
  } satisfies Partial<CSSStyleDeclaration>)
  document.body.appendChild(ghost)

  const DURATION = 950
  const start = performance.now()
  const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / DURATION)
    // the sticky moves while the camera follows: aim at where it is right now
    const b = board.rectOf(note.id)
    const to = b ? { x: b.left + 14, y: b.top + 14 } : { x: a.left, y: a.top }
    const e = ease(t)
    const x = a.left + (to.x - a.left) * e
    const y = a.top - 4 + (to.y - a.top + 4) * e - Math.sin(Math.PI * e) * 40
    ghost.style.transform = `translate(${x}px, ${y}px) scale(${1 - 0.1 * e})`
    ghost.style.opacity = String(t < 0.12 ? t / 0.12 : t > 0.85 ? (1 - t) / 0.15 : 1)
    if (t < 1) requestAnimationFrame(step)
    else ghost.remove()
  }
  requestAnimationFrame(step)
}
