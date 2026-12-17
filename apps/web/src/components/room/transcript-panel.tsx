'use client'

import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  type LucideIcon,
  ArrowDown,
  CircleCheck,
  CircleHelp,
  Hash,
  Lightbulb,
  ListTodo,
  X,
} from 'lucide-react'
import { noteQuotes, noteSegmentIds, type Activity, type Note, type Room, type TranscriptSegment } from '@openroom/shared'
import { buildEntries, type Entry } from '@/lib/entries'
import { Speaker } from '@/components/people'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { clock, NOTE_LABEL } from '@/lib/format'
import { cn } from '@/lib/utils'
import { AgendaList, OutcomesList, outcomeCount } from './board-lists'
import { useFocus } from './focus'

const NOTE_ICON: Record<Note['kind'], LucideIcon> = {
  idea: Lightbulb,
  decision: CircleCheck,
  action: ListTodo,
  question: CircleHelp,
  number: Hash,
}

const sameItems = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i])

/** The side panel's tabs: what was said, the agenda, and the outcomes. */
export type PanelTab = 'transcript' | 'agenda' | 'outcomes'
const isPanelTab = (v: string): v is PanelTab => v === 'transcript' || v === 'agenda' || v === 'outcomes'

type PanelProps = {
  room: Room
  /** the room's notes without deleted stickies */
  notes: Note[]
  visible: boolean
  tab: PanelTab
  setTab: (tab: PanelTab) => void
  onClose: () => void
}

/**
 * The side panel: the transcript, the agenda (topics the board agent named) and
 * the outcomes (decisions, action items, open questions), as tabs. Asking
 * Claude happens on the board (whiteboard/ask-composer.tsx).
 */
export function TranscriptPanel({ room, notes, visible: panelVisible, tab, setTab, onClose }: PanelProps) {
  // the transcript only scrolls itself while its tab is the one showing
  const visible = panelVisible && tab === 'transcript'
  const scroller = useRef<HTMLDivElement>(null)
  const [live, setLive] = useState(true)
  const entries = useMemo(() => buildEntries(room.segments, room.activity), [room.segments, room.activity])
  // a note underlines words in every sentence it was said in; its badge sits under the first
  const notesBySegment = useMemo(() => {
    const map = new Map<string, Mark[]>()
    for (const note of notes) {
      for (const [i, { segmentId, quote }] of noteQuotes(note).entries()) {
        map.set(segmentId, [...(map.get(segmentId) ?? []), { note, quote, first: i === 0 }])
      }
    }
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
    <aside aria-label="Meeting panel" className="flex min-h-0 min-w-0 flex-1 flex-col border-l bg-sidebar">
      <Tabs value={tab} onValueChange={v => isPanelTab(v) && setTab(v)} className="min-h-0 flex-1 gap-0">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b px-3">
          <TabsList variant="line" aria-label="Meeting panel">
            <TabsTrigger value="transcript">Transcript</TabsTrigger>
            <TabsTrigger value="agenda">
              Agenda
              {room.board.topics.length > 0 && <Badge variant="secondary">{room.board.topics.length}</Badge>}
            </TabsTrigger>
            <TabsTrigger value="outcomes">
              Outcomes
              {outcomeCount(notes) > 0 && <Badge variant="secondary">{outcomeCount(notes)}</Badge>}
            </TabsTrigger>
          </TabsList>
          <Button
            variant="ghost"
            size="icon-sm"
            className="ml-auto lg:hidden"
            aria-label="Close panel"
            onClick={onClose}
          >
            <X />
          </Button>
        </div>
        <TabsContent value="transcript" forceMount className="relative">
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
        </TabsContent>
        <TabsContent value="agenda" className="overflow-y-auto overscroll-contain">
          <AgendaList topics={room.board.topics} current={room.board.currentTopicId} ended={ended} />
        </TabsContent>
        <TabsContent value="outcomes" className="overflow-y-auto overscroll-contain">
          <OutcomesList notes={notes} />
        </TabsContent>
      </Tabs>
    </aside>
  )
}

/** A note's words to underline in one sentence; `first` when the note started there (its badge goes under it). */
type Mark = { note: Note; quote: string; first: boolean }
const NO_MARKS: Mark[] = []

type TurnProps = { turn: Extract<Entry, { kind: 'turn' }>; notesBySegment: Map<string, Mark[]> }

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
            <Segment key={s.id} segment={s} marks={notesBySegment.get(s.id) ?? NO_MARKS} />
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

function Segment({ segment, marks }: { segment: TranscriptSegment; marks: Mark[] }) {
  const { focus, setFocus, revealOnBoard } = useFocus()
  const notes = marks.filter(m => m.first).map(m => m.note)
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
        <QuotedText text={segment.text} marks={segment.final ? marks : NO_MARKS} />
      </p>
      {segment.final && notes.length > 0 && (
        <div className="mt-1.5 mb-1 flex flex-wrap gap-1.5">
          {notes.map(n => {
            const Icon = NOTE_ICON[n.kind]
            const point = () => setFocus({ segmentIds: noteSegmentIds(n), noteId: n.id })
            return (
              <Badge
                key={n.id}
                asChild
                variant="outline"
                className="animate-rise cursor-pointer gap-1 rounded-full bg-background font-normal text-muted-foreground transition-colors hover:border-claude/40 hover:text-foreground"
              >
                <button
                  type="button"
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
function QuotedText({ text, marks }: { text: string; marks: Mark[] }) {
  const { setFocus, revealOnBoard } = useFocus()
  const spans = marks
    .map(({ note, quote }) => ({ note, quote, at: quote ? text.indexOf(quote) : -1 }))
    .filter(s => s.at >= 0)
    .sort((a, b) => a.at - b.at)
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (const { note, quote, at } of spans) {
    if (at < cursor) continue // overlapping quotes: keep the first
    const point = () => setFocus({ segmentIds: noteSegmentIds(note), noteId: note.id })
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
        {quote}
      </mark>,
    )
    cursor = at + quote.length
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
        <button
          type="button"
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
                <button
                  type="button"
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
