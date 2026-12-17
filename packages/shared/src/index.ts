import { z } from 'zod'
import { normalizeMeetUrl } from './meet.ts'
import { MeetingSummary, type SummaryEvent } from './summary.ts'

/**
 * The contract between the agent server and the board.
 *
 * The agent never draws pixels. It keeps a small, typed model of the meeting and
 * the web app renders it:
 *
 *   notes        the highlighter (every finished sentence): ideas, decisions,
 *                action items, open questions, key numbers. Each one is a sticky.
 *   board        the board agent (every ~25 s or "Claude, …"): the current topic
 *                and the agenda so far, sticky clusters ("sort these by…"), a
 *                diagram, option comparisons, a timeline
 *   activity     a log of what Claude changed, shown inline in the transcript
 *   suggestions  what the teammate says: ideas, risks, looked-up facts and
 *                answers, shown inline in the transcript
 *
 * Claude draws all of it on a shared tldraw whiteboard (as a sync client on the
 * agent server, see apps/agent/src/canvas). People can move and edit what
 * Claude drew; when they delete or rewrite one of its stickies, the note is
 * marked here too (dismissed / editedText) so prompts and exports follow.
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
 * idea: a proposal, risk, concern or option someone put forward (brainstorm items)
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
  /** question: set when someone answered it later (segmentId: where, absent when typed on the board) */
  answer: z.object({ text: z.string(), segmentId: z.string().optional() }).optional(),
  /** someone deleted this sticky on the board: leave it out of prompts and exports */
  dismissed: z.boolean().optional(),
  /** someone rewrote the sticky's text on the board: use it instead of `text` */
  editedText: z.string().optional(),
  createdAt: z.number(),
})
export type Note = z.infer<typeof Note>

// ── Board (the board agent) ────────────────────────────────────────────────────

export const Topic = z.object({
  /** stable, so the board agent can rename or update a topic instead of adding a new one (old saves get one at load) */
  id: z.string().default(''),
  title: z.string(),
  /** one sentence: where the conversation is on this topic */
  gist: z.string(),
  /** when the topic started: the start of the segment that opened it. Stickies said from here on go in its column. */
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

export const Diagram = z.object({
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
 * Stickies Claude sorted on request ("Claude, sort these from easiest to
 * hardest"): a titled frame with labelled columns. A note sits in at most one
 * cluster; the rest stay in the default notes frame, grouped by topic.
 */
export const Cluster = z.object({
  id: z.string(),
  title: z.string(),
  columns: z.array(z.object({ label: z.string(), noteIds: z.array(z.string()) })),
})
export type Cluster = z.infer<typeof Cluster>

export const Board = z.object({
  /** the agenda, in the order the topics started */
  topics: z.array(Topic),
  /** the topic being discussed now (people can go back to an earlier one); absent = the last one */
  currentTopicId: z.string().optional(),
  clusters: z.array(Cluster).default([]),
  diagram: Diagram,
  comparisons: z.array(Comparison),
  milestones: z.array(Milestone),
})
export type Board = z.infer<typeof Board>

export const emptyBoard = (): Board => ({
  topics: [],
  clusters: [],
  diagram: { title: '', nodes: [], edges: [], width: 0, height: 0 },
  comparisons: [],
  milestones: [],
})

// ── Activity ────────────────────────────────────────────────────────────────

export const ActivityTarget = z.enum(['topic', 'cluster', 'diagram', 'comparison', 'timeline', 'notes'])
export type ActivityTarget = z.infer<typeof ActivityTarget>

export const Activity = z.object({
  id: z.string(),
  /** meeting time it happened at (ms since start), to place it in the transcript */
  atMs: z.number(),
  text: z.string(),
  target: ActivityTarget,
  /** what it touched (cluster id, diagram node ids, note ids…), so the board can point at it */
  refs: z.array(z.string()).default([]),
})
export type Activity = z.infer<typeof Activity>

// ── Teammate ────────────────────────────────────────────────────────────────

/**
 * What Claude says as a teammate, in the panel next to the transcript:
 *   idea    a fix or an option the group hasn't considered
 *   risk    something that could go wrong with what they're about to do
 *   fact    a looked-up answer to a question that came up (with sources)
 *   answer  a reply to someone who asked Claude directly
 */
export const SuggestionKind = z.enum(['idea', 'risk', 'fact', 'answer'])
export type SuggestionKind = z.infer<typeof SuggestionKind>

export const Source = z.object({ title: z.string(), url: z.string() })
export type Source = z.infer<typeof Source>

export const Suggestion = z.object({
  id: z.string(),
  kind: SuggestionKind,
  /** a few words, shown in bold */
  title: z.string(),
  /** one to three short sentences */
  text: z.string(),
  /** web pages it read for this (only ones it actually found) */
  sources: z.array(Source).default([]),
  /** the transcript lines it's responding to */
  segmentIds: z.array(z.string()).default([]),
  /** when someone asked directly: who and what */
  askedBy: z.string().optional(),
  asked: z.string().optional(),
  /** meeting time it happened at (ms since start), to place it in the transcript */
  atMs: z.number(),
  createdAt: z.number(),
})
export type Suggestion = z.infer<typeof Suggestion>

/** What the teammate is doing right now (shown under the transcript). */
export const TeammateState = z.enum(['idle', 'thinking', 'searching'])
export type TeammateState = z.infer<typeof TeammateState>

// ── Room ────────────────────────────────────────────────────────────────────

export const AgentStatus = z.enum(['joining', 'listening', 'thinking', 'drawing', 'ended'])
export type AgentStatus = z.infer<typeof AgentStatus>

/** mock: a replay · recall, vexa: a bot joins the call · device: a browser captures the audio, no bot */
export const MeetingSourceKind = z.enum(['mock', 'vexa', 'recall', 'device'])
export type MeetingSourceKind = z.infer<typeof MeetingSourceKind>

export const Room = z.object({
  id: z.string(),
  title: z.string(),
  meetingUrl: z.string().optional(),
  source: MeetingSourceKind,
  /** live = Claude; scripted = a recorded agent run (a demo replay with agent: 'scripted', or without an API key) */
  agent: z.enum(['live', 'scripted']),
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
  suggestions: z.array(Suggestion).default([]),
  /** what the teammate is doing now (saves before the rename called this `helper`; it's never saved busy) */
  teammate: TeammateState.default('idle'),
  /** what the notes writer wrote at the end of the meeting (summary.ts); absent until then */
  summary: MeetingSummary.optional(),
  /**
   * The day the meeting is on (YYYY-MM-DD), when it isn't today: a replay of a
   * recorded meeting keeps its own date, so "Thursday" lands in the right week.
   * The board agent and the teammate get it as "Today". Absent = the real date.
   */
  meetingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  createdAt: z.number(),
})
export type Room = z.infer<typeof Room>

/** One past or live meeting in the list on the home page. */
export const RoomSummary = z.object({
  id: z.string(),
  title: z.string(),
  source: MeetingSourceKind,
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
  | { type: 'suggestion'; suggestion: Suggestion }
  | { type: 'teammate'; teammate: TeammateState }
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
    /** Google Meet URL. Required for a bot, optional for device capture, ignored for the mock source. */
    meetingUrl: MeetUrl.optional(),
    source: MeetingSourceKind.default('mock'),
    title: z.string().trim().max(LIMITS.title).default('Untitled meeting'),
    /** mock only: which script in apps/agent/scripts to replay (a file name, never a path) */
    script: z
      .string()
      .regex(/^[a-z0-9-]+$/, 'A script name: lowercase letters, digits and dashes')
      .max(80)
      .optional(),
    /** mock only: playback speed multiplier */
    speed: z.number().min(0.25).max(50).optional(),
    /** mock only: force the scripted agent even when an API key is set */
    agent: z.enum(['live', 'scripted']).optional(),
  })
  .refine(b => b.source === 'mock' || b.source === 'device' || b.meetingUrl, {
    message: 'A Google Meet link is required',
    path: ['meetingUrl'],
  })
export type CreateRoomBody = z.infer<typeof CreateRoomBody>

export const AskBody = z.object({
  text: z.string().trim().min(1).max(LIMITS.ask),
  from: z.string().trim().min(1).max(80).default('Board'),
  /** what the person selected on the whiteboard when they asked ("about this"), as its current text */
  selection: z.array(z.string().max(LIMITS.selectionItem)).max(LIMITS.selectionItems).optional(),
  /**
   * Who should take it: the board agent (draw, sort, add to the board) or the
   * teammate (questions, opinions, look-ups). The quick-ask buttons know;
   * free text leaves it out and the server decides.
   */
  to: z.enum(['board', 'teammate']).optional(),
})
export type AskBody = z.infer<typeof AskBody>

// ── team password and Meet links (see session.ts and meet.ts) ──────────────

export * from './session.ts'
export * from './meet.ts'
export * from './format.ts'
export * from './summary.ts'
export * from './stickies.ts'
