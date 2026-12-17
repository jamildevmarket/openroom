'use client'

import { ArrowUpRight } from 'lucide-react'
import { NOTE_COLOR, noteSegmentIds, type Note, type Topic } from '@openroom/shared'
import { Badge } from '@/components/ui/badge'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { clock, noteLine } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useFocus } from './focus'
import { outcomes } from './meeting-notes'

/**
 * The side panel's Agenda and Outcomes tabs: what used to sit as dropdowns in
 * the bar above the board. Clicking a row shows it on the board.
 */

/** The topics the board agent has named (set_topic), oldest first; the one being discussed now is marked. */
export function AgendaList({ topics, current, ended }: { topics: Topic[]; current?: string; ended: boolean }) {
  const { revealOnBoard } = useFocus()
  const now = ended ? undefined : (topics.find(t => t.id === current) ?? topics.at(-1))?.id
  if (!topics.length) {
    return (
      <Empty className="mt-10">
        <EmptyHeader>
          <EmptyTitle>No topics yet</EmptyTitle>
          <EmptyDescription>Claude names each topic as the conversation moves on.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }
  return (
    <ol className="flex flex-col gap-1 p-3">
      {topics.map(t => (
        <li key={t.id}>
          <button
            type="button"
            className={cn(
              'flex w-full items-baseline gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-paper',
              t.id === now && 'bg-claude-soft/60',
            )}
            onClick={() => revealOnBoard({ target: 'topic', refs: [t.id] })}
          >
            <span className="tabular w-10 shrink-0 font-mono text-xs text-muted-foreground">{clock(t.startMs)}</span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="font-medium">{t.title}</span>
                {t.id === now && <Badge variant="secondary">Now</Badge>}
              </span>
              {t.gist && <span className="mt-0.5 block text-sm leading-6 text-muted-foreground">{t.gist}</span>}
            </span>
          </button>
        </li>
      ))}
    </ol>
  )
}

/** Decisions, action items and open questions: the stickies on the board, grouped. Then what the colours mean. */
export function OutcomesList({ notes }: { notes: Note[] }) {
  const { revealOnBoard, setFocus } = useFocus()
  const groups = outcomes(notes)
  return (
    <div className="flex flex-col gap-6 p-3">
      {!groups.some(g => g.items.length) && (
        <Empty className="mt-7">
          <EmptyHeader>
            <EmptyTitle>Nothing decided yet</EmptyTitle>
            <EmptyDescription>Decisions, action items and open questions appear here as people say them.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {groups.map(({ label, icon: Icon, items }) =>
        !items.length ? null : (
          <section key={label}>
            <h3 className="mb-1 flex items-center gap-2 px-2 text-sm font-medium">
              <Icon className="size-4 text-primary" />
              {label}
              <span className="tabular ml-auto text-xs font-normal text-muted-foreground">{items.length}</span>
            </h3>
            <ul>
              {items.map(n => {
                const point = () => setFocus({ segmentIds: noteSegmentIds(n), noteId: n.id })
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      className="flex w-full items-baseline gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-paper"
                      onMouseEnter={point}
                      onMouseLeave={() => setFocus(null)}
                      onFocus={point}
                      onBlur={() => setFocus(null)}
                      onClick={() => revealOnBoard({ refs: [n.id] })}
                    >
                      <ArrowUpRight className="size-3.5 shrink-0 text-primary" />
                      <span className="min-w-0 flex-1">{noteLine(n)}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        ),
      )}
      <section className="border-t px-2 pt-4">
        <h3 className="mb-2 text-xs font-medium text-muted-foreground">Sticky colors</h3>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {Object.entries(NOTE_COLOR).map(([label, { paper: color }]) => (
            <span key={label} className="flex items-center gap-1.5 text-xs capitalize">
              <span className="size-3 rounded-sm" style={{ background: color }} />
              {label}
            </span>
          ))}
        </div>
      </section>
    </div>
  )
}

/** How many outcomes there are, for the tab's badge. */
export const outcomeCount = (notes: Note[]) => outcomes(notes).reduce((n, g) => n + g.items.length, 0)
