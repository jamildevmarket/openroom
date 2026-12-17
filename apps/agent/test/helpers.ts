import type { Mastra } from '@mastra/core'
import { emptyBoard, type Note, type Room, type TranscriptSegment } from '@openroom/shared'
import type { MeetingCallbacks, MeetingSource } from '../src/meeting/types.ts'

/** A final transcript line. */
export const seg = (id: string, speaker: string, text: string, startMs: number, final = true): TranscriptSegment => ({
  id,
  speaker,
  text,
  startMs,
  final,
})

/** A room that only lives in the test (no store), with a few lines said. */
export function makeRoom(over: Partial<Room> = {}): Room {
  return {
    id: 'room-1',
    title: 'Test meeting',
    source: 'recall',
    status: 'listening',
    rev: 0,
    participants: ['Anna', 'Marcus'],
    segments: [
      seg('s1', 'Anna', 'Let us plan the launch', 0),
      seg('s2', 'Marcus', 'The payments service times out at peak', 5_000),
      seg('s3', 'Anna', 'We could add a queue in front of it', 10_000),
      seg('live:Marcus', 'Marcus', 'and then', 15_000, false),
    ],
    notes: [],
    board: emptyBoard(),
    activity: [],
    suggestions: [],
    teammate: 'idle',
    createdAt: 0,
    ...over,
  }
}

export const note = (id: string, kind: Note['kind'], text: string, segmentId: string, extra: Partial<Note> = {}): Note => ({
  id,
  kind,
  text,
  segmentId,
  quote: '',
  createdAt: 0,
  ...extra,
})

/** A promise you resolve or reject from outside. */
export function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// ── a fake Mastra: the agents answer with whatever the test says ──────────────

type TextPart = { type: 'text'; text: string }
/** One model call an agent got: its prompt as plain text, and the options it was called with. */
export type Call = { agent: string; prompt: string; options: CallOptions }
type CallOptions = { instructions?: string; requestContext?: { get(key: string): unknown }; [key: string]: unknown }
/** What a streaming agent sends back: tool calls, errors. */
export type Chunk = { type: 'tool-call'; payload: { toolName: string } } | { type: 'error'; payload: { error: unknown } }

type Handlers = {
  /** the highlighter judging lines: return its structured output */
  highlighter?: (call: Call) => Promise<unknown> | unknown
  /** the highlighter sorting a typed ask (instructions are ROUTE_INSTRUCTIONS) */
  route?: (call: Call) => Promise<'board' | 'teammate'> | 'board' | 'teammate'
  /** the board agent: an async generator of chunks (do the "tool calls" against the store yourself) */
  board?: (call: Call) => AsyncIterable<Chunk>
  teammate?: (call: Call) => AsyncIterable<Chunk>
  /** the notes writer: return the summary content */
  notesWriter?: (call: Call) => Promise<unknown> | unknown
}

const promptText = (input: unknown): string => {
  if (typeof input === 'string') return input
  if (Array.isArray(input)) {
    return input
      .map(m => (typeof m?.content === 'string' ? m.content : ((m?.content ?? []) as TextPart[]).map(p => p.text).join('\n')))
      .join('\n')
  }
  return String(input)
}

/** Nothing to say: an agent that calls no tools. */
async function* silent(): AsyncIterable<Chunk> {}

export function fakeMastra(handlers: Handlers = {}) {
  const calls: Call[] = []
  const agent = (id: string) => ({
    getModel: () => ({ modelId: `fake/${id}` }),
    async generate(input: unknown, options: CallOptions = {}) {
      const call: Call = { agent: id, prompt: promptText(input), options }
      if (id === 'highlighter' && options.instructions) {
        calls.push({ ...call, agent: 'route' })
        return { object: { to: await (handlers.route?.(call) ?? 'teammate') }, totalUsage: {} }
      }
      calls.push(call)
      if (id === 'highlighter') return { object: (await handlers.highlighter?.(call)) ?? { results: [] }, totalUsage: {} }
      if (id === 'notes-writer') {
        const object = await handlers.notesWriter?.(call)
        if (!object) throw new Error('no notes writer in this test')
        return { object, totalUsage: {} }
      }
      throw new Error(`fake ${id} has no generate`)
    },
    async stream(input: unknown, options: CallOptions = {}) {
      const call: Call = { agent: id, prompt: promptText(input), options }
      calls.push(call)
      const run = id === 'board-agent' ? handlers.board : id === 'teammate' ? handlers.teammate : undefined
      return { fullStream: (run ?? silent)(call), totalUsage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }) }
    },
  })
  const agents = new Map(['highlighter', 'board-agent', 'teammate', 'notes-writer'].map(id => [id, agent(id)]))
  const mastra = { getAgentById: (id: string) => agents.get(id) } as unknown as Mastra
  return { mastra, calls, of: (name: string) => calls.filter(c => c.agent === name) }
}

export const toolCall = (toolName: string): Chunk => ({ type: 'tool-call', payload: { toolName } })

// ── a meeting source the test drives ───────────────────────────────────────

export class FakeSource implements MeetingSource {
  cb!: MeetingCallbacks
  chat: string[] = []
  started = 0
  stopped = 0
  botId?: string
  constructor(private opts: { failStart?: Error; botId?: string; resumable?: boolean } = {}) {
    this.botId = opts.botId
    if (opts.resumable) this.resume = async () => {}
  }
  resume?: () => Promise<void>
  async start() {
    this.started++
    if (this.opts.failStart) throw this.opts.failStart
    this.cb.onJoined()
  }
  async postChat(text: string) {
    this.chat.push(text)
  }
  async stop() {
    this.stopped++
  }
  /** someone said a whole line */
  say(segment: TranscriptSegment) {
    this.cb.onSegment(segment)
  }
}

/** A factory the controller can call, keeping hold of the source it made. */
export function sourceFactory(source: FakeSource) {
  return (cb: MeetingCallbacks) => {
    source.cb = cb
    return source
  }
}

/** Let promise callbacks and zero-delay work run. */
export const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) await new Promise(r => setImmediate(r))
}
