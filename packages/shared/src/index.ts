import { z } from 'zod'
import { normalizeMeetUrl } from './meet.ts'
import { MeetingSummary, type SummaryEvent } from './summary.ts'

/**
 * The contract between the agent server and the board.
 *
 * The agent never draws pixels. It keeps a small, typed model of the meeting and
 * the web app renders it:
 *
 *   notes        the highlighter (every finished sentence): the minutes as they
 *                happen: key points, decisions, action items, open questions,
 *                key numbers. Shown in the Notes view and the side panel, grouped
 *                by agenda topic; never drawn on the board.
 *   board        the board agent (every ~25 s or "Claude, …"): the current topic
 *                and the agenda so far, a small diagram per subject, option
 *                comparisons, a timeline
 *   activity     a log of what Claude changed, shown inline in the transcript
 *
 * Claude draws the board on a shared tldraw whiteboard (as a sync client on the
 * agent server, see apps/agent/src/canvas): the agenda on top, then one frame
 * per diagram, then comparisons and the timeline. People can move and edit
 * what Claude drew.
 *
 * Everything keeps the id of the transcript segment it came from, so the board
 * can jump from any item back to the exact words.
 */

// ── Transcript ──────────────────────────────────────────────────────────────

export const TranscriptSegment = z.object({
  id: z.string(),
  speaker: z.string(),
  text: z.string(),
  /** ms since the meeting started */
  startMs: z.number(),
  /** false while the speech-to-text engine may still revise it */
  final: z.boolean(),
})
export type TranscriptSegment = z.infer<typeof TranscriptSegment>

// ── Notes (the highlighter) ────────────────────────────────────────────────────

/**
 * idea: a key point (stored as `idea` so older meetings still read): a point
 *   worth having in the minutes, naming its subject so it stands on its own
 * decision · action · question · number: what the meeting produced
 */
export const NoteKind = z.enum(['idea', 'decision', 'action', 'question', 'number'])
export type NoteKind = z.infer<typeof NoteKind>

export const Note = z.object({
  id: z.string(),
  kind: NoteKind,
  /** short rewrite shown on the board */
  text: z.string(),
  /** action: who does it */
  owner: z.string().optional(),
  /** action: when, as said ("Dec 8", "Thursday") */
  due: z.string().optional(),
  /** number: the figure itself ("40%", "5 min") */
  value: z.string().optional(),
  /** provenance: the segment this came from … */
  segmentId: z.string(),
  /** … and the exact words in it to underline */
  quote: z.string(),
  /** the idea went on in the next sentences (the highlighter's revision): the words to underline in each */
  more: z.array(z.object({ segmentId: z.string(), quote: z.string() })).optional(),
  /** question: set when someone answered it later (segmentId: where, absent when typed on the board) */
  answer: z.object({ text: z.string(), segmentId: z.string().optional() }).optional(),
  /** older meetings: someone deleted this note's sticky on the board; left out of prompts and exports */
  dismissed: z.boolean().optional(),
  /** older meetings: someone rewrote the note's sticky on the board; used instead of `text` */
  editedText: z.string().optional(),
  createdAt: z.number(),
  /** the highlighter rewrote it once the next few sentences made the idea clearer */
  revisedAt: z.number().optional(),
})
export type Note = z.infer<typeof Note>

/** Every sentence a note was said in, with the words to underline in each: the first one, then the ones it went on into. */
export const noteQuotes = (note: Pick<Note, 'segmentId' | 'quote' | 'more'>) => [{ segmentId: note.segmentId, quote: note.quote }, ...(note.more ?? [])]
/** The ids of every sentence a note was said in, in order. */
export const noteSegmentIds = (note: Pick<Note, 'segmentId' | 'quote' | 'more'>) => noteQuotes(note).map(q => q.segmentId)

// ── Board (the board agent) ────────────────────────────────────────────────────

export const Topic = z.object({
  /** stable, so the board agent can rename or update a topic instead of adding a new one (old saves get one at load) */
  id: z.string().default(''),
  title: z.string(),
  /** one sentence: where the conversation is on this topic */
  gist: z.string(),
  /** when the topic started: the start of the segment that opened it. Notes said from here on belong to it. */
  startMs: z.number(),
  /** the segment that opened it, when the board agent said which */
  segmentId: z.string().optional(),
})
export type Topic = z.infer<typeof Topic>

export const DiagramNodeKind = z.enum(['step', 'service', 'store', 'person', 'external', 'decision', 'risk'])
export type DiagramNodeKind = z.infer<typeof DiagramNodeKind>

/** Diagram node size in board pixels (the server lays out, the board draws). */
export const DIAGRAM_NODE = { w: 200, h: 84 } as const

export const DiagramNode = z.object({
  id: z.string(),
  label: z.string(),
  kind: DiagramNodeKind,
  /** a few words under the label */
  detail: z.string().optional(),
  segmentIds: z.array(z.string()).default([]),
  /** layout, filled in by the server (top-left corner) */
  x: z.number().optional(),
  y: z.number().optional(),
})
export type DiagramNode = z.infer<typeof DiagramNode>

export const DiagramEdge = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
})
export type DiagramEdge = z.infer<typeof DiagramEdge>

/** Hard limits on a diagram, so it stays small enough to read at a glance (the board ops enforce them). */
export const DIAGRAM_LIMITS = { nodes: 8, label: 32, detail: 40 } as const

/** One small diagram about one subject. A meeting has a few at most. */
export const Diagram = z.object({
  id: z.string(),
  /** the agenda topic it belongs to, so the board can place it in meeting order */
  topicId: z.string().optional(),
  title: z.string(),
  nodes: z.array(DiagramNode),
  edges: z.array(DiagramEdge),
  width: z.number().default(0),
  height: z.number().default(0),
})
export type Diagram = z.infer<typeof Diagram>

export const Comparison = z.object({
  id: z.string(),
  title: z.string(),
  options: z.array(z.object({ label: z.string(), chosen: z.boolean().default(false) })),
  /** one row per criterion, one cell per option (same order as options) */
  rows: z.array(z.object({ criterion: z.string(), cells: z.array(z.string()) })),
  segmentIds: z.array(z.string()).default([]),
})
export type Comparison = z.infer<typeof Comparison>

export const Milestone = z.object({
  id: z.string(),
  /** as shown: "Dec 8", "Thursday", "end of Q1" */
  date: z.string(),
  /** sort key, e.g. 20261208; relative dates get a best guess */
  order: z.number(),
  text: z.string(),
  owner: z.string().optional(),
  /** where the date was said; absent when it came from a request typed on the board */
  segmentId: z.string().optional(),
})
export type Milestone = z.infer<typeof Milestone>

/**
 * Boards saved before diagrams were a list had one `diagram` (and sticky
 * `clusters`, now gone): read the old diagram as a list of one.
 */
function upgradeBoard(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || 'diagrams' in raw) return raw
  const { diagram, clusters: _clusters, ...rest } = raw as Record<string, unknown>
  const old = diagram && typeof diagram === 'object' ? (diagram as Record<string, unknown>) : undefined
  const nodes = Array.isArray(old?.nodes) ? old.nodes : []
  return { ...rest, diagrams: old && nodes.length ? [{ id: 'diagram', ...old, title: old.title || 'Diagram' }] : [] }
}

export const Board = z.preprocess(
  upgradeBoard,
  z.object({
    /** the agenda, in the order the topics started */
    topics: z.array(Topic),
    /** the topic being discussed now (people can go back to an earlier one); absent = the last one */
    currentTopicId: z.string().optional(),
    /** one small diagram per subject that needed a picture, in the order they were started */
    diagrams: z.array(Diagram).default([]),
    comparisons: z.array(Comparison),
    milestones: z.array(Milestone),
  }),
)
export type Board = z.infer<typeof Board>

export const emptyBoard = (): Board => ({
  topics: [],
  diagrams: [],
  comparisons: [],
  milestones: [],
})

// ── Activity ────────────────────────────────────────────────────────────────

/** `cluster` only in older meetings' activity (sorted stickies are gone) */
export const ActivityTarget = z.enum(['topic', 'cluster', 'diagram', 'comparison', 'timeline', 'notes'])
export type ActivityTarget = z.infer<typeof ActivityTarget>

export const Activity = z.object({
  id: z.string(),
  /** meeting time it happened at (ms since start), to place it in the transcript */
  atMs: z.number(),
  text: z.string(),
  target: ActivityTarget,
  /** what it touched (topic id, diagram id or node ids, note ids…), so the board can point at it */
  refs: z.array(z.string()).default([]),
})
export type Activity = z.infer<typeof Activity>

// ── Room ────────────────────────────────────────────────────────────────────

export const AgentStatus = z.enum(['joining', 'listening', 'thinking', 'drawing', 'ended'])
export type AgentStatus = z.infer<typeof AgentStatus>

/** recall: a bot joins the call · device: a browser captures the audio, no bot */
export const MeetingSourceKind = z.enum(['recall', 'device'])
export type MeetingSourceKind = z.infer<typeof MeetingSourceKind>

/**
 * What a saved meeting says it came from. Older meetings can also say vexa (a
 * bot openroom no longer has) or mock (a demo replay, removed too); they stay
 * readable, and a restart ends them.
 */
export const SavedSourceKind = z.enum(['recall', 'device', 'vexa', 'mock'])
export type SavedSourceKind = z.infer<typeof SavedSourceKind>

export const Room = z.object({
  id: z.string(),
  title: z.string(),
  meetingUrl: z.string().optional(),
  source: SavedSourceKind,
  /**
   * joining → listening ⇄ thinking / drawing → ended. `ended` is final: the
   * server's store refuses to leave it (apps/agent/src/room/store.ts).
   */
  status: AgentStatus,
  /**
   * One line for the header, in any status: why the bot isn't in yet (Meet
   * turned it away), that Claude is having trouble, or why the meeting stopped.
   */
  notice: z.string().optional(),
  /** the meeting bot's id at the provider (Recall), so a restarted server can find it again */
  botId: z.string().optional(),
  /** bumped on every change; a canvas save records the room rev it was written with */
  rev: z.number().default(0),
  participants: z.array(z.string()),
  segments: z.array(TranscriptSegment),
  notes: z.array(Note),
  board: Board,
  activity: z.array(Activity),
  /** what the notes writer wrote at the end of the meeting (summary.ts); absent until then */
  summary: MeetingSummary.optional(),
  /**
   * The day the meeting is on (YYYY-MM-DD), when it isn't the day it was
   * created: only older demo replays have it, kept so they show their own day.
   * The board agent gets it as "Today". Absent = the real date.
   */
  meetingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  createdAt: z.number(),
})
export type Room = z.infer<typeof Room>

/** One past or live meeting in the list on the home page. */
export const RoomSummary = z.object({
  id: z.string(),
  title: z.string(),
  source: SavedSourceKind,
  status: AgentStatus,
  createdAt: z.number(),
  /** how far the transcript got (ms) */
  durationMs: z.number(),
  participants: z.array(z.string()),
  /** what was discussed, in order */
  topics: z.array(z.string()),
  notes: z.number(),
  decisions: z.number(),
  actions: z.number(),
})
export type RoomSummary = z.infer<typeof RoomSummary>

// ── Events streamed to the board (SSE) ──────────────────────────────────────

export type RoomEvent =
  | { type: 'snapshot'; room: Room }
  | { type: 'segment'; segment: TranscriptSegment }
  | { type: 'note'; note: Note }
  | { type: 'board'; board: Board }
  | { type: 'activity'; activity: Activity }
  | { type: 'status'; status: AgentStatus }
  | { type: 'notice'; notice?: string }
  | { type: 'participants'; participants: string[] }
  /** the meeting was deleted; the stream closes right after this */
  | { type: 'deleted' }
  | SummaryEvent

// ── HTTP API ────────────────────────────────────────────────────────────────

/** Limits on what people can send, so one request can't blow up a prompt or a file. */
export const LIMITS = { title: 120, ask: 2000, selectionItem: 2000, selectionItems: 40 } as const

/** A Google Meet link, with or without https:// (normalised to the canonical URL). */
const MeetUrl = z
  .string()
  .max(300)
  .transform((input, ctx) => {
    const url = normalizeMeetUrl(input)
    if (!url) {
      ctx.addIssue({ code: 'custom', message: 'Not a Google Meet link (meet.google.com/abc-defg-hij)' })
      return z.NEVER
    }
    return url
  })

export const CreateRoomBody = z
  .object({
    /** Google Meet URL. Required for a bot, optional for device capture. */
    meetingUrl: MeetUrl.optional(),
    source: MeetingSourceKind.default('recall'),
    title: z.string().trim().max(LIMITS.title).default('Untitled meeting'),
  })
  .refine(b => b.source === 'device' || b.meetingUrl, {
    message: 'A Google Meet link is required',
    path: ['meetingUrl'],
  })
export type CreateRoomBody = z.infer<typeof CreateRoomBody>

export const AskBody = z.object({
  text: z.string().trim().min(1).max(LIMITS.ask),
  from: z.string().trim().min(1).max(80).default('Board'),
  /** what the person selected on the whiteboard when they asked ("about this"), as its current text */
  selection: z.array(z.string().max(LIMITS.selectionItem)).max(LIMITS.selectionItems).optional(),
})
export type AskBody = z.infer<typeof AskBody>

// ── team password and Meet links (see session.ts and meet.ts) ──────────────

export * from './session.ts'
export * from './meet.ts'
export * from './format.ts'
export * from './summary.ts'
export * from './stickies.ts'
