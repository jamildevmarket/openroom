import { z } from 'zod'

/**
 * The summary the notes writer writes once, at the end of the meeting
 * (apps/agent/src/loops/notes-writer.ts): one pass over the whole transcript and the
 * live notes, with duplicates merged and decisions the group later reversed
 * left out. Each item points at the transcript lines that support it, so the
 * Notes tab can jump to where it was said.
 *
 * Until it's written (or if writing it failed) the Notes tab and the export
 * use the live notes the highlighter took during the call.
 */

const Item = z.object({
  text: z.string(),
  /** the transcript segments that support it (ids that exist in the room) */
  segmentIds: z.array(z.string()),
})

/** What the notes writer returns (and what is kept on the room, with `status: 'ready'`). */
export const SummaryContent = z.object({
  /** a short paragraph: what the meeting was about and where it landed */
  summary: z.string(),
  decisions: z.array(Item),
  actions: z.array(Item.extend({ owner: z.string().optional(), due: z.string().optional() })),
  openQuestions: z.array(Item),
})
export type SummaryContent = z.infer<typeof SummaryContent>
export type SummaryItem = z.infer<typeof Item>
export type SummaryAction = SummaryContent['actions'][number]

/**
 * `room.summary`:
 *   writing  the meeting is ending and the notes are being written ("Writing the summary…")
 *   ready    the notes, written by `by` (a model id; "replay" on older demo replays)
 * No summary at all means use the live notes (a meeting still going, or writing failed).
 */
export const MeetingSummary = z.discriminatedUnion('status', [
  z.object({ status: z.literal('writing'), startedAt: z.number() }),
  SummaryContent.extend({ status: z.literal('ready'), by: z.string(), createdAt: z.number() }),
])
export type MeetingSummary = z.infer<typeof MeetingSummary>

/** Streamed to the board when the summary starts, lands, or is dropped (undefined). */
export type SummaryEvent = { type: 'summary'; summary?: MeetingSummary }
