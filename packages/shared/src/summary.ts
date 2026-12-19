import { z } from 'zod'

/**
 * The minutes the notes writer writes at the end of the meeting
 * (apps/agent/src/loops/notes-writer.ts), and again when someone asks for a
 * rewrite: one pass over the whole transcript and the live notes. An overview,
 * what was discussed topic by topic, then decisions, actions and open
 * questions, with duplicates merged and decisions the group later reversed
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

/** One subject of the meeting, as the minutes tell it. */
export const SummaryTopic = z.object({
  title: z.string(),
  /** full sentences with the concrete details: tools, prices, numbers, names, reasons */
  points: z.array(z.string()),
  /** the transcript segments where it was discussed */
  segmentIds: z.array(z.string()),
})

/** What the notes writer returns (and what is kept on the room, with `status: 'ready'`). */
export const SummaryContent = z.object({
  /** the overview, 4–8 sentences: what the meeting was about and where it landed */
  summary: z.string(),
  /** what was discussed, subject by subject (summaries written before this existed have none) */
  topics: z.array(SummaryTopic).default([]),
  decisions: z.array(Item),
  actions: z.array(Item.extend({ owner: z.string().optional(), due: z.string().optional() })),
  openQuestions: z.array(Item),
})
export type SummaryContent = z.infer<typeof SummaryContent>
export type SummaryItem = z.infer<typeof Item>
export type SummaryAction = SummaryContent['actions'][number]
export type SummaryTopic = z.infer<typeof SummaryTopic>

const ReadySummary = SummaryContent.extend({ status: z.literal('ready'), by: z.string(), createdAt: z.number() })
export type ReadySummary = z.infer<typeof ReadySummary>

/**
 * `room.summary`:
 *   writing  the notes are being written ("Writing the summary…"), at the end
 *            of the meeting or on a rewrite; `previous` is the summary a
 *            rewrite replaces, and comes back if the rewrite fails
 *   ready    the notes, written by `by` (a model id; "replay" on older demo replays)
 * No summary at all means use the live notes (a meeting still going, or writing failed).
 */
export const MeetingSummary = z.discriminatedUnion('status', [
  z.object({ status: z.literal('writing'), startedAt: z.number(), previous: ReadySummary.optional() }),
  ReadySummary,
])
export type MeetingSummary = z.infer<typeof MeetingSummary>

/** A rewrite still "writing" after this long is stuck: show the summary it was replacing. */
export const SUMMARY_STUCK_MS = 10 * 60_000

/**
 * The summary to show, and whether a new one is being written: the ready one;
 * during a rewrite, the one it replaces; none while the first one is being
 * written. A write stuck for SUMMARY_STUCK_MS counts as over.
 */
export function visibleSummary(summary: MeetingSummary | undefined, now = Date.now()): { summary?: ReadySummary; writing: boolean } {
  if (!summary) return { writing: false }
  if (summary.status === 'ready') return { summary, writing: false }
  return { summary: summary.previous, writing: now - summary.startedAt <= SUMMARY_STUCK_MS }
}

/** Streamed to the board when the summary starts, lands, or is dropped (undefined). */
export type SummaryEvent = { type: 'summary'; summary?: MeetingSummary }
