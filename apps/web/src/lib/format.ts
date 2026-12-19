import { ownerDue, visibleSummary, type Note, type Room, type Topic, type TranscriptSegment } from '@openroom/shared'

export { clock } from '@openroom/shared'

/** 140_000 → "2 min", 40_000 → "<1 min" */
export function duration(ms: number) {
  const min = Math.round(ms / 60_000)
  return min < 1 ? '<1 min' : `${min} min`
}

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .map(p => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()

/** Meeting time now: where the transcript has got to. */
export const meetingNow = (segments: TranscriptSegment[]) => {
  const last = segments.at(-1)
  return last ? last.startMs + 1 : 0
}

export const NOTE_LABEL: Record<Note['kind'], string> = {
  idea: 'Key point',
  decision: 'Decision',
  action: 'Action',
  question: 'Question',
  number: 'Number',
}

/** Notes still in the minutes (on older boards, someone may have deleted a note's sticky). */
export const liveNotes = (notes: Note[]) => notes.filter(n => !n.dismissed)

/** A note's text (on older boards, someone may have rewritten its sticky). */
export const noteText = (n: Note) => n.editedText ?? n.text

/** "Ship the beta · Marcus · Friday": the same line in the transcript, in Notes and in the export. */
export const noteLine = (n: Note) => [noteText(n), ownerDue(n.owner, n.due)].filter(Boolean).join(' · ')

/** The notes Claude wrote at the end of the meeting, once they're ready (during a rewrite, the ones being replaced). */
export const readySummary = (room: Room) => visibleSummary(room.summary).summary

/**
 * The live notes under the agenda topic they were said in, in meeting order.
 * Notes said before the first topic go with it; without topics there is one
 * group with no topic.
 */
export function notesByTopic(notes: Note[], topics: Topic[], segments: TranscriptSegment[]) {
  const startOf = new Map(segments.map(s => [s.id, s.startMs]))
  const groups: { topic?: Topic; notes: Note[] }[] = topics.length ? topics.map(topic => ({ topic, notes: [] })) : [{ notes: [] }]
  for (const note of notes) {
    const saidAt = startOf.get(note.segmentId) ?? 0
    let at = 0
    for (let k = 0; k < topics.length; k++) if (topics[k].startMs <= saidAt) at = k
    groups[at].notes.push(note)
  }
  return groups
}

/**
 * The meeting as Markdown: paste it into Notion, Slack or an email after the
 * call. The overview, what was discussed and the outcomes come from the
 * minutes Claude wrote at the end when there are some, else from the live
 * notes.
 */
export function toMarkdown(room: Room) {
  const { board } = room
  const notes = liveNotes(room.notes)
  const summary = readySummary(room)
  const by = (k: Note['kind']) => notes.filter(n => n.kind === k)
  const lines = [`# ${room.title}`, '']
  if (summary?.summary) lines.push('## Summary', summary.summary, '')
  if (summary?.topics.length) {
    lines.push('## What was discussed', '')
    for (const topic of summary.topics) lines.push(`### ${topic.title}`, ...topic.points.map(p => `- ${p}`), '')
  }
  if (board.topics.length) {
    lines.push('## Agenda', ...board.topics.map(t => `- **${t.title}**: ${t.gist}`), '')
  }
  if (!summary?.topics.length && by('idea').length) lines.push('## Key points', ...by('idea').map(n => `- ${noteText(n)}`), '')
  if (summary) {
    const who = (a: { owner?: string; due?: string }) => ownerDue(a.owner, a.due)
    if (summary.decisions.length) lines.push('## Decisions', ...summary.decisions.map(d => `- ${d.text}`), '')
    if (summary.actions.length) {
      lines.push('## Action items', ...summary.actions.map(a => `- [ ] ${a.text}${who(a) ? ` (${who(a)})` : ''}`), '')
    }
    if (summary.openQuestions.length) lines.push('## Open questions', ...summary.openQuestions.map(q => `- ${q.text}`), '')
  } else {
    lines.push(...liveOutcomes(by))
  }
  for (const c of board.comparisons) {
    lines.push(`## ${c.title}`, '', `| | ${c.options.map(o => (o.chosen ? `**${o.label}** ✓` : o.label)).join(' | ')} |`)
    lines.push(`|---|${c.options.map(() => '---').join('|')}|`)
    for (const r of c.rows) lines.push(`| ${r.criterion} | ${r.cells.join(' | ')} |`)
    lines.push('')
  }
  if (board.milestones.length) {
    lines.push('## Timeline', ...board.milestones.map(m => `- **${m.date}**: ${m.text}${m.owner ? ` (${m.owner})` : ''}`), '')
  }
  if (by('number').length) lines.push('## Key numbers', ...by('number').map(n => `- **${n.value}** ${noteText(n)}`), '')
  return lines.join('\n')
}

/** Decisions, action items and questions from the live notes (before the summary exists). */
function liveOutcomes(by: (k: Note['kind']) => Note[]) {
  const lines: string[] = []
  if (by('decision').length) lines.push('## Decisions', ...by('decision').map(n => `- ${noteText(n)}`), '')
  if (by('action').length) {
    const who = (n: Note) => ownerDue(n.owner, n.due)
    lines.push('## Action items', ...by('action').map(n => `- [ ] ${noteText(n)}${who(n) ? ` (${who(n)})` : ''}`), '')
  }
  if (by('question').length) {
    lines.push(
      '## Questions',
      ...by('question').map(n => `- ${noteText(n)}${n.answer ? ` → ${n.answer.text}` : ' (open)'}`),
      '',
    )
  }
  return lines
}

/** The day the meeting is on: its meetingDate (older demo replays kept the day they were set on), else the day it started. */
export function meetingDay(room: Pick<Room, 'meetingDate' | 'createdAt'>) {
  if (!room.meetingDate) return new Date(room.createdAt)
  const [y, m, d] = room.meetingDate.split('-').map(Number)
  return new Date(y, m - 1, d)
}
