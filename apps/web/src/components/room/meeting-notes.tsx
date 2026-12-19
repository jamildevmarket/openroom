import { useState } from 'react'
import { ownerDue, visibleSummary, type Note, type Room, type SummaryAction } from '@openroom/shared'
import { ArrowUpRight, CircleCheck, CircleHelp, ListTodo, Loader2, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { clock, meetingDay, NOTE_LABEL, notesByTopic, noteLine, noteText } from '@/lib/format'
import { rewriteSummary } from '@/lib/use-room'
import { useFocus } from './focus'

/** Decisions, action items and open questions, in that order. */
export function outcomes(notes: Note[]) {
  return [
    { label: 'Decisions', icon: CircleCheck, items: notes.filter(n => n.kind === 'decision') },
    { label: 'Action items', icon: ListTodo, items: notes.filter(n => n.kind === 'action') },
    { label: 'Open questions', icon: CircleHelp, items: notes.filter(n => n.kind === 'question' && !n.answer) },
  ]
}

/** One line in an outcomes list, whether it came from the summary or a live note. */
type Row = { key: string; text: string; who?: string; atMs?: number; reveal: () => void }

/**
 * The Notes tab: the meeting's minutes. Once the meeting has ended and Claude
 * has written them (room.summary): an overview, what was discussed topic by
 * topic, and deduped outcomes, each pointing at where it was said. Until then
 * (or if writing them failed): the agenda, each topic with the notes taken
 * under it, then the outcomes. A finished meeting's summary can be written
 * again; the old one stays until the new one lands. `notes` skips deleted ones.
 */
export function MeetingNotes({ room, notes }: { room: Room; notes: Note[] }) {
  const { revealSegment } = useFocus()
  const { summary, writing } = visibleSummary(room.summary)
  const startOf = new Map(room.segments.map(s => [s.id, s.startMs]))
  const show = (segmentId: string | undefined) => () => segmentId && revealSegment(segmentId, { open: true })

  const fromSummary = (items: { text: string; segmentIds: string[] }[], kind: Note['kind']): Row[] =>
    items.map((item, i) => ({
      key: `${kind}-${i}`,
      text: item.text,
      who: kind === 'action' ? ownerDue((item as SummaryAction).owner, (item as SummaryAction).due) : undefined,
      atMs: item.segmentIds[0] === undefined ? undefined : startOf.get(item.segmentIds[0]),
      reveal: show(item.segmentIds[0]),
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
            atMs: startOf.get(n.segmentId),
            reveal: show(n.segmentId),
          }),
        ),
      }))

  const byTopic = notesByTopic(notes, room.board.topics, room.segments).filter(g => g.topic || g.notes.length)
  const empty = !summary && !byTopic.length && !groups.some(g => g.rows.length > 0) && !writing

  return (
    <article className="mx-auto max-w-3xl px-6 py-10 wrap-anywhere sm:px-12 sm:py-14">
      <h1 className="font-serif text-4xl tracking-tight">{room.title}</h1>
      <p className="mt-2 text-muted-foreground">
        {meetingDay(room).toLocaleDateString(undefined, { dateStyle: 'long' })}
        {room.participants.length > 0 && ` · ${room.participants.join(', ')}`}
      </p>
      <SummaryStatus room={room} writing={writing} hasSummary={!!summary} />
      {summary?.summary && (
        <section className="mt-9">
          <h2 className="mb-4 font-serif text-2xl">Summary</h2>
          <p className="text-base leading-7">{summary.summary}</p>
        </section>
      )}
      {summary && summary.topics.length > 0 && (
        <section className="mt-8 border-t pt-6">
          <h2 className="mb-4 font-serif text-2xl">What was discussed</h2>
          <div className="flex flex-col gap-6">
            {summary.topics.map(topic => {
              const first = topic.segmentIds[0]
              const at = first === undefined ? undefined : startOf.get(first)
              return (
                <section key={topic.title}>
                  <h3 className="flex items-baseline gap-3 font-semibold">
                    {first ? (
                      <button type="button" className="text-left hover:text-primary" onClick={show(first)}>
                        {topic.title}
                      </button>
                    ) : (
                      topic.title
                    )}
                    {at !== undefined && <span className="font-mono text-xs font-normal text-muted-foreground">{clock(at)}</span>}
                  </h3>
                  <ul className="mt-2 flex list-disc flex-col gap-1.5 pl-5 text-base leading-7">
                    {topic.points.map(point => (
                      <li key={point}>{point}</li>
                    ))}
                  </ul>
                </section>
              )
            })}
          </div>
        </section>
      )}
      {!summary && byTopic.length > 0 && (
        <section className="mt-9">
          <h2 className="mb-4 font-serif text-2xl">Notes</h2>
          <ol className="flex flex-col gap-6">
            {byTopic.map(({ topic, notes: said }) => (
              <li key={topic?.id ?? 'notes'} className="flex items-baseline gap-4">
                <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{topic ? clock(topic.startMs) : ''}</span>
                <div className="min-w-0 flex-1">
                  {topic && <h3 className="font-semibold">{topic.title}</h3>}
                  {topic?.gist && <p className="mt-1 text-base leading-7 text-muted-foreground">{topic.gist}</p>}
                  {said.length > 0 && (
                    <ul className="mt-2 flex flex-col">
                      {said.map(n => (
                        <li key={n.id}>
                          <button
                            type="button"
                            className="flex w-full items-baseline gap-2 rounded-lg px-2 py-1 text-left text-base hover:bg-paper"
                            onClick={show(n.segmentId)}
                          >
                            <span className="w-20 shrink-0 text-xs text-muted-foreground">
                              {n.kind === 'number' && n.value ? n.value : NOTE_LABEL[n.kind]}
                            </span>
                            <span className="flex-1">{noteLine(n)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
      {summary && room.board.topics.length > 0 && (
        <section className="mt-8 border-t pt-6">
          <h2 className="mb-4 font-serif text-2xl">Agenda</h2>
          <ol className="flex flex-col gap-4">
            {room.board.topics.map(topic => (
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
      {empty && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{room.status === 'ended' ? 'No notes' : 'Listening for the first topic…'}</EmptyTitle>
            <EmptyDescription>The minutes appear here as Claude takes notes.</EmptyDescription>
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
                  <button
                    type="button"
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

/** "Writing the summary…", or, on a finished meeting, the button to write it again. */
function SummaryStatus({ room, writing, hasSummary }: { room: Room; writing: boolean; hasSummary: boolean }) {
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (writing) {
    return (
      <p className="mt-6 flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="size-4 animate-spin text-primary" />
        {hasSummary ? 'Rewriting the summary… the current one stays until the new one is ready.' : 'Writing the summary…'}
      </p>
    )
  }
  if (room.status !== 'ended' || !room.segments.some(s => s.final)) return null
  return (
    <div className="mt-6 flex flex-wrap items-center gap-3">
      <Button
        variant="outline"
        size="sm"
        disabled={sending}
        onClick={async () => {
          setSending(true)
          setError(null)
          try {
            await rewriteSummary(room.id)
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Couldn’t start the rewrite. Try again.')
          } finally {
            setSending(false)
          }
        }}
      >
        {sending ? <Loader2 className="animate-spin" /> : <RotateCw />}
        {hasSummary ? 'Rewrite summary' : 'Write summary'}
      </Button>
      {error && (
        <span role="alert" className="text-sm text-destructive">
          {error}
        </span>
      )}
    </div>
  )
}
