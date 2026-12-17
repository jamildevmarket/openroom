import { noteSegmentIds, ownerDue, type Note, type Room, type SummaryAction } from '@openroom/shared'
import { ArrowUpRight, CircleCheck, CircleHelp, ListTodo, Loader2 } from 'lucide-react'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { clock, meetingDay, noteText, readySummary } from '@/lib/format'
import { useFocus } from './focus'

/** Decisions, action items and open questions, in that order. */
export function outcomes(notes: Note[]) {
  return [
    { label: 'Decisions', icon: CircleCheck, items: notes.filter(n => n.kind === 'decision') },
    { label: 'Action items', icon: ListTodo, items: notes.filter(n => n.kind === 'action') },
    { label: 'Open questions', icon: CircleHelp, items: notes.filter(n => n.kind === 'question' && !n.answer) },
  ]
}

/** One line in an outcomes list, whether it came from the summary or a live sticky. */
type Row = { key: string; text: string; who?: string; atMs?: number; reveal: () => void }

/**
 * The Notes tab: the agenda with a line per topic, then the outcomes. Once the
 * meeting has ended and Claude has written the notes (room.summary), they
 * replace the live stickies: a summary paragraph and deduped outcomes, each
 * pointing at where it was said. Until then (or if writing them failed) it
 * shows the live notes. `notes` skips deleted stickies.
 */
export function MeetingNotes({ room, notes }: { room: Room; notes: Note[] }) {
  const { revealOnBoard, revealSegment } = useFocus()
  const summary = readySummary(room)
  const writing = room.summary?.status === 'writing'
  const topics = room.board.topics
  const startOf = new Map(room.segments.map(s => [s.id, s.startMs]))

  /** Show an item where it came from: its stickies on the board, else the line in the transcript. */
  const revealSource = (segmentIds: string[], kind: Note['kind']) => () => {
    const from = notes.filter(n => noteSegmentIds(n).some(id => segmentIds.includes(id)))
    const stickies = from.some(n => n.kind === kind) ? from.filter(n => n.kind === kind) : from
    if (stickies.length) revealOnBoard({ refs: stickies.map(n => n.id) })
    else if (segmentIds[0]) revealSegment(segmentIds[0], { open: true })
  }
  const fromSummary = (items: { text: string; segmentIds: string[] }[], kind: Note['kind']): Row[] =>
    items.map((item, i) => ({
      key: `${kind}-${i}`,
      text: item.text,
      who: kind === 'action' ? ownerDue((item as SummaryAction).owner, (item as SummaryAction).due) : undefined,
      atMs: item.segmentIds[0] === undefined ? undefined : startOf.get(item.segmentIds[0]),
      reveal: revealSource(item.segmentIds, kind),
    }))

  const groups = summary
    ? [
        { label: 'Decisions', rows: fromSummary(summary.decisions, 'decision') },
        { label: 'Action items', rows: fromSummary(summary.actions, 'action') },
        { label: 'Open questions', rows: fromSummary(summary.openQuestions, 'question') },
      ]
    : outcomes(notes).map(({ label, items }) => ({
        label,
        rows: items.map(
          (n): Row => ({
            key: n.id,
            text: noteText(n),
            who: ownerDue(n.owner, n.due),
            reveal: () => revealOnBoard({ refs: [n.id] }),
          }),
        ),
      }))

  return (
    <article className="mx-auto max-w-3xl px-6 py-10 wrap-anywhere sm:px-12 sm:py-14">
      <h1 className="font-serif text-4xl tracking-tight">{room.title}</h1>
      <p className="mt-2 text-muted-foreground">
        {meetingDay(room).toLocaleDateString(undefined, { dateStyle: 'long' })}
        {room.participants.length > 0 && ` · ${room.participants.join(', ')}`}
      </p>
      {writing && (
        <p className="mt-6 flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin text-primary" />
          Writing the summary…
        </p>
      )}
      {summary?.summary && (
        <section className="mt-9">
          <h2 className="mb-4 font-serif text-2xl">Summary</h2>
          <p className="text-base leading-7">{summary.summary}</p>
        </section>
      )}
      {topics.length > 0 && (
        <section className={summary ? 'mt-8 border-t pt-6' : 'mt-9'}>
          <h2 className="mb-4 font-serif text-2xl">{summary ? 'Agenda' : 'Summary'}</h2>
          <ol className="flex flex-col gap-4">
            {topics.map(topic => (
              <li key={topic.id} className="flex items-baseline gap-4">
                <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{clock(topic.startMs)}</span>
                <div>
                  <h3 className="font-semibold">{topic.title}</h3>
                  <p className="mt-1 text-base leading-7">{topic.gist}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
      {!summary && !topics.length && !groups.some(g => g.rows.length > 0) && !writing && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{room.status === 'ended' ? 'No notes' : 'Listening for the first topic…'}</EmptyTitle>
            <EmptyDescription>Summaries and outcomes appear here as Claude updates the board.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {groups.map(({ label, rows }) =>
        !rows.length ? null : (
          <section className="mt-8 border-t pt-6" key={label}>
            <h2 className="mb-3 font-serif text-2xl">{label}</h2>
            <ul>
              {rows.map(row => (
                <li key={row.key}>
                  <button type="button"
                    className="flex w-full items-baseline gap-3 rounded-lg px-2 py-2 text-left text-base hover:bg-paper"
                    onClick={row.reveal}
                  >
                    <ArrowUpRight className="size-4 shrink-0 text-primary" />
                    <span className="flex-1">
                      {row.text}
                      {row.who && <span className="text-muted-foreground"> · {row.who}</span>}
                    </span>
                    {row.atMs !== undefined && (
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">{clock(row.atMs)}</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ),
      )}
    </article>
  )
}
