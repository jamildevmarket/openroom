'use client'

import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AudioLines,
  ChevronDown,
  Workflow,
  type LucideIcon,
  ArrowDown,
  ArrowUp,
  CircleCheck,
  CircleHelp,
  Hash,
  Lightbulb,
  ListTodo,
  RotateCw,
  TriangleAlert,
  X,
} from 'lucide-react'
import type { Activity, Note, Room, TranscriptSegment } from '@openroom/shared'
import { buildEntries, type Entry } from '@/lib/entries'
import { Speaker } from '@/components/people'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group'
import { askClaude } from '@/lib/use-room'
import { clock, NOTE_LABEL } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useFocus } from './focus'

const NOTE_ICON: Record<Note['kind'], LucideIcon> = {
  idea: Lightbulb,
  decision: CircleCheck,
  action: ListTodo,
  question: CircleHelp,
  number: Hash,
}

const sameItems = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i])
const NO_NOTES: Note[] = []

type PanelProps = {
  room: Room
  /** the room's notes without deleted stickies */
  notes: Note[]
  /** false once the meeting ended */
  askable: boolean
  name: string
  visible: boolean
  onClose: () => void
}

export function TranscriptPanel({ room, notes, askable, name, visible, onClose }: PanelProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const [live, setLive] = useState(true)
  const entries = useMemo(() => buildEntries(room.segments, room.activity), [room.segments, room.activity])
  const notesBySegment = useMemo(() => {
    const map = new Map<string, Note[]>()
    for (const note of notes) map.set(note.segmentId, [...(map.get(note.segmentId) ?? []), note])
    return map
  }, [notes])
  const ended = room.status === 'ended'

  // biome-ignore lint/correctness/useExhaustiveDependencies: entries, notes and ended are triggers: stay at the bottom whenever the feed grows
  useLayoutEffect(() => {
    const el = scroller.current
    if (visible && el && live) el.scrollTop = el.scrollHeight
  }, [entries, notes, live, visible, ended])

  function onScroll() {
    const el = scroller.current
    if (el && visible) setLive(el.scrollHeight - el.scrollTop - el.clientHeight < 48)
  }

  return (
    <aside aria-label="Meeting transcript" className="flex min-h-0 min-w-0 flex-1 flex-col border-l bg-sidebar">
      <div className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
        <AudioLines className="size-4 text-muted-foreground" />
        <h2 className="text-sm font-medium">Transcript</h2>
        <span className="tabular ml-auto text-xs text-muted-foreground max-sm:hidden">
          {room.segments.filter(s => s.final).length} lines
        </span>
        <Button variant="ghost" size="icon-sm" className="lg:hidden max-sm:ml-auto" aria-label="Close transcript" onClick={onClose}>
          <X />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          onScroll={onScroll}
          className={cn(
            'h-full overflow-y-auto overscroll-contain px-5 pb-5 wrap-anywhere',
            live && 'mask-t-from-[calc(100%-24px)]',
          )}
        >
          {!entries.length && (
            <p className="py-6 text-sm text-muted-foreground">
              {ended ? 'No speech recorded.' : 'Waiting for someone to speak…'}
            </p>
          )}
          {entries.map(e =>
            e.kind === 'turn' ? (
              <Turn key={e.id} turn={e} notesBySegment={notesBySegment} />
            ) : (
              <ActivityGroup key={e.id} items={e.items} />
            ),
          )}
        </div>
        {!live && (
          <Button
            variant="outline"
            size="sm"
            className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md"
            onClick={() => setLive(true)}
          >
            <ArrowDown /> {ended ? 'Jump to end' : 'Jump to live'}
          </Button>
        )}
      </div>
      {askable && <AskBox roomId={room.id} name={name} />}
    </aside>
  )
}

type TurnProps = { turn: Extract<Entry, { kind: 'turn' }>; notesBySegment: Map<string, Note[]> }

/** One speaker's consecutive lines. Skips re-rendering unless its own lines or the notes changed. */
const Turn = memo(
  function Turn({ turn, notesBySegment }: TurnProps) {
    return (
      <div className="animate-rise pt-5">
        <div className="flex items-center gap-2">
          <Speaker name={turn.speaker} />
          <span className="min-w-0 truncate text-sm font-semibold">{turn.speaker}</span>
          <span className="tabular ml-auto font-mono text-xs text-muted-foreground">{clock(turn.startMs)}</span>
        </div>
        <div className="mt-1 flex flex-col gap-0.5 pl-8">
          {turn.segments.map(s => (
            <Segment key={s.id} segment={s} notes={notesBySegment.get(s.id) ?? NO_NOTES} />
          ))}
        </div>
      </div>
    )
  },
  (a, b) =>
    a.notesBySegment === b.notesBySegment &&
    a.turn.speaker === b.turn.speaker &&
    a.turn.startMs === b.turn.startMs &&
    sameItems(a.turn.segments, b.turn.segments),
)

function Segment({ segment, notes }: { segment: TranscriptSegment; notes: Note[] }) {
  const { focus, setFocus, revealOnBoard } = useFocus()
  const lit = !!focus?.segmentIds.includes(segment.id)

  return (
    <div
      data-seg={segment.id}
      // "Show source" moves keyboard focus here
      tabIndex={-1}
      className={cn(
        '-mx-1.5 rounded-md px-1.5 py-0.5 transition-colors duration-200 outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        lit && 'bg-claude-soft',
      )}
    >
      <p className={cn('text-[15px] leading-6', segment.final ? 'text-foreground/90' : 'caret text-muted-foreground')}>
        <QuotedText text={segment.text} notes={segment.final ? notes : NO_NOTES} />
      </p>
      {segment.final && notes.length > 0 && (
        <div className="mt-1.5 mb-1 flex flex-wrap gap-1.5">
          {notes.map(n => {
            const Icon = NOTE_ICON[n.kind]
            const point = () => setFocus({ segmentIds: [segment.id], noteId: n.id })
            return (
              <Badge
                key={n.id}
                asChild
                variant="outline"
                className="animate-rise cursor-pointer gap-1 rounded-full bg-background font-normal text-muted-foreground transition-colors hover:border-claude/40 hover:text-foreground"
              >
                <button type="button"
                  onMouseEnter={point}
                  onMouseLeave={() => setFocus(null)}
                  onFocus={point}
                  onBlur={() => setFocus(null)}
                  onClick={() => revealOnBoard({ refs: [n.id] })}
                >
                  <Icon className="text-claude" />
                  {n.kind === 'number' ? n.value : NOTE_LABEL[n.kind]}
                  {n.owner && <span className="opacity-70">· {n.owner}</span>}
                </button>
              </Badge>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** The segment text with each note's quote underlined (one warm stroke). */
function QuotedText({ text, notes }: { text: string; notes: Note[] }) {
  const { setFocus, revealOnBoard } = useFocus()
  const spans = notes
    .map(note => ({ note, at: note.quote ? text.indexOf(note.quote) : -1 }))
    .filter(s => s.at >= 0)
    .sort((a, b) => a.at - b.at)
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (const { note, at } of spans) {
    if (at < cursor) continue // overlapping quotes: keep the first
    const point = () => setFocus({ segmentIds: [note.segmentId], noteId: note.id })
    parts.push(<Fragment key={`text-${cursor}`}>{text.slice(cursor, at)}</Fragment>)
    parts.push(
      // biome-ignore lint/a11y/useSemanticElements: a quote inside running text; a <button> is inline-block and would stop long quotes wrapping with the sentence
      <mark
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: same reason: the highlighted quote is the control
        role="button"
        tabIndex={0}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            revealOnBoard({ refs: [note.id] })
          }
        }}
        key={note.id}
        data-quote-note={note.id}
        className="quote-mark inline cursor-pointer bg-transparent text-left text-inherit"
        onMouseEnter={point}
        onMouseLeave={() => setFocus(null)}
        onFocus={point}
        onBlur={() => setFocus(null)}
        onClick={() => revealOnBoard({ refs: [note.id] })}
      >
        {note.quote}
      </mark>,
    )
    cursor = at + note.quote.length
  }
  parts.push(<Fragment key={`text-${cursor}`}>{text.slice(cursor)}</Fragment>)
  return <>{parts}</>
}

const ActivityGroup = memo(
  function ActivityGroup({ items }: { items: Activity[] }) {
    const [open, setOpen] = useState(false)
    const { revealOnBoard } = useFocus()
    return (
      <div className="animate-rise mt-4">
        <button type="button"
          className="flex w-full items-center gap-2 rounded-lg py-1 text-left text-sm text-muted-foreground hover:text-foreground"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <ClaudeMark />
          <span>
            <strong className="font-medium text-foreground">Claude</strong> updated the board
          </span>
          <span className="tabular ml-auto text-xs">
            {items.length} {items.length === 1 ? 'edit' : 'edits'}
          </span>
          <ChevronDown className={cn('size-4', open && 'rotate-180')} />
        </button>
        {open && (
          <ul className="mt-1 ml-3 flex flex-col gap-1 border-l pl-4">
            {items.map(a => (
              <li key={a.id}>
                <button type="button"
                  onClick={() => revealOnBoard({ target: a.target, refs: a.refs })}
                  className="text-left text-sm text-muted-foreground hover:text-primary"
                >
                  {a.text}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  },
  (a, b) => sameItems(a.items, b.items),
)

/** label, what's sent, icon */
const QUICK_ASKS: ReadonlyArray<readonly [string, string, LucideIcon]> = [
  ['Sort notes', 'Sort the stickies', ListTodo],
  ['Diagram', 'Draw this as a diagram', Workflow],
]

type Sending = { state: 'idle' } | { state: 'sending' } | { state: 'sent' } | { state: 'error'; message: string; ask: string }

function AskBox({ roomId, name }: { roomId: string; name: string }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState<Sending>({ state: 'idle' })
  const sentTimer = useRef<ReturnType<typeof setTimeout>>(undefined)

  async function send(value: string) {
    const ask = value.trim()
    if (!ask || sending.state === 'sending') return
    setSending({ state: 'sending' })
    clearTimeout(sentTimer.current)
    try {
      await askClaude(roomId, { text: ask, from: name })
      // a quick ask leaves whatever you were typing alone
      setText(current => (current.trim() === ask ? '' : current))
      setSending({ state: 'sent' })
      sentTimer.current = setTimeout(() => setSending({ state: 'idle' }), 2500)
    } catch (err) {
      // keep the draft: the error says what to do, and Retry sends the same thing again
      setSending({ state: 'error', ask, message: err instanceof Error ? err.message : 'Couldn’t send. Try again.' })
    }
  }

  return (
    <form
      className="flex shrink-0 flex-col gap-3 border-t p-4"
      onSubmit={event => {
        event.preventDefault()
        void send(text)
      }}
    >
      <div className="flex flex-wrap gap-1.5">
        {QUICK_ASKS.map(([label, prompt, Icon]) => (
          <Button
            key={prompt}
            type="button"
            variant="outline"
            size="sm"
            title={prompt}
            aria-label={prompt}
            disabled={sending.state === 'sending'}
            onClick={() => void send(prompt)}
          >
            <Icon data-icon="inline-start" />
            {label}
          </Button>
        ))}
      </div>
      {sending.state === 'error' && (
        <div role="alert" className="flex items-center gap-2 text-sm text-destructive">
          <TriangleAlert className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">{sending.message}</span>
          <Button type="button" variant="outline" size="xs" onClick={() => void send(sending.ask)}>
            <RotateCw /> Retry
          </Button>
        </div>
      )}
      <InputGroup className="shadow-xs">
        <InputGroupTextarea
          id="meeting-ask"
          aria-label="Ask Claude"
          value={text}
          placeholder="Ask Claude to change the board…"
          rows={2}
          maxLength={2000}
          className="px-3 pt-3"
          onChange={e => {
            setText(e.target.value)
            if (sending.state === 'error') setSending({ state: 'idle' })
          }}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send(text)
            }
          }}
        />
        <InputGroupAddon align="block-end">
          <ClaudeMark />
          <span className="text-xs" role="status">
            {sending.state === 'sending' ? 'Sending…' : sending.state === 'sent' ? 'Sent to Claude' : 'Enter to send'}
          </span>
          <Button
            type="submit"
            className="ml-auto"
            size="icon"
            disabled={!text.trim() || sending.state === 'sending'}
            aria-label="Send"
          >
            <ArrowUp />
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </form>
  )
}

/** Claude's small mark: its colour with a spark. */
export function ClaudeMark({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full bg-claude-soft text-claude',
        className,
      )}
    >
      <svg viewBox="0 0 16 16" className="size-4" aria-hidden>
        <path
          d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    </span>
  )
}
