import type { Activity, TranscriptSegment } from '@openroom/shared'

/** One row in the transcript: a speaker's turn, or a run of Claude's board changes. */
export type Entry =
  | { kind: 'turn'; id: string; speaker: string; startMs: number; segments: TranscriptSegment[] }
  | { kind: 'activity'; id: string; items: Activity[] }

/**
 * Segments grouped into speaker turns, with Claude's board updates slotted in
 * where they happened (grouped per run).
 * Cheap to rebuild; the rows (transcript-panel.tsx) skip re-rendering when their part didn't change.
 */
export function buildEntries(segments: TranscriptSegment[], activity: Activity[]) {
  const entries: Entry[] = []
  const events = [...activity].sort((x, y) => x.atMs - y.atMs)
  let a = 0
  function pushActivity(until: number) {
    const items: Activity[] = []
    while (a < events.length && events[a].atMs <= until) items.push(events[a++])
    if (items.length) entries.push({ kind: 'activity', id: `act-${items[0].id}`, items })
  }
  for (const s of segments) {
    if (!s.final && !s.text) continue // a live draft that was replaced
    pushActivity(s.startMs)
    const last = entries.at(-1)
    if (last?.kind === 'turn' && last.speaker === s.speaker) last.segments.push(s)
    else entries.push({ kind: 'turn', id: s.id, speaker: s.speaker, startMs: s.startMs, segments: [s] })
  }
  pushActivity(Infinity)
  return entries
}
