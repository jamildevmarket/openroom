import type { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import type { Suggestion } from '@openroom/shared'
import { env } from '../env.ts'
import { log } from '../log.ts'
import type { TeammateRequestContext } from '../mastra/agents/teammate.ts'
import { rooms } from '../room/store.ts'
import { modelOptions, modelId, timedCall, waited } from './model.ts'
import { liveNotes, newestFirstFit, noteText, quoted, selectionBlock, text, today, transcriptParts } from './transcript.ts'
import type { Ask } from './types.ts'

/**
 * The teammate: Opus with web search speaks up in the panel next to the
 * transcript when it has something a sharp colleague would add: a fix, a
 * risk, a looked-up fact, or an answer to someone who asked.
 *
 *   trigger  every ~40 s while people talk (at most one unprompted message a
 *            minute), soon after an open question, and right away when
 *            someone asks Claude a question (out loud or typed)
 *   prompt   whole transcript blocks (cached), then open questions,
 *            decisions, what it already said, the newest lines, the request
 *            and what they selected
 *   call     Opus with web search and the `suggest` tool, 90 s deadline
 *   apply    `suggest` posts to the panel; an answer to a spoken question also
 *            goes in the call's chat, since the person may not be looking at the board
 */

/** the last 200–300 lines, sliding 100 at a time (each slide rewrites the cache once) */
const WINDOW = { keep: 200, step: 100 }
/** what it already said: the newest messages that fit, so a long meeting can't grow the prompt without end */
const SAID_CHARS = 4_000
const LIST_CHARS = 4_000

export async function runTeammate(
  mastra: Mastra,
  roomId: string,
  ask: Ask | undefined,
  postChat: (text: string) => Promise<void>,
): Promise<Suggestion[]> {
  const room = rooms.get(roomId)
  if (!room) return []

  // ── prompt: stable first, changing last (transcript.ts) ──
  const notes = liveNotes(room.notes)
  const open = notes.filter(n => n.kind === 'question' && !n.answer).map(n => `- ${noteText(n)}`)
  const decided = notes.filter(n => n.kind === 'decision').map(n => `- ${noteText(n)}`)
  const said = room.suggestions.map(s => `- (${s.kind}${s.askedBy ? `, to ${s.askedBy}` : ''}) ${s.title}: ${s.text}`)
  const list = (lines: string[], what: string, none: string) => newestFirstFit(lines, LIST_CHARS, what).join('\n') || none
  const { whole, latest } = transcriptParts(room.segments.filter(s => s.final), WINDOW)
  const content = [
    ...whole,
    text(
      [
        `Open questions on the board:\n${list(open, 'questions', '(none)')}`,
        `Decisions so far:\n${list(decided, 'decisions', '(none)')}`,
        `What you already said in this call:\n${newestFirstFit(said, SAID_CHARS, 'messages').join('\n') || '(nothing yet)'}`,
      ].join('\n\n'),
    ),
    ...latest,
    text(
      [
        today(room),
        ask
          ? [
              `${ask.from} asked you${ask.spoken ? ' out loud, in the call' : ' (typed on the board)'}: ${quoted(ask.from, ask.text)}`,
              selectionBlock(ask.selection),
            ]
              .filter(Boolean)
              .join('\n')
          : 'Is there something worth saying right now?',
      ].join('\n\n'),
    ),
  ]

  // ── call ──
  const requestContext = new RequestContext<TeammateRequestContext>()
  requestContext.set('roomId', roomId)
  requestContext.set('found', new Map())
  requestContext.set('posted', [])
  if (ask) {
    requestContext.set('askedBy', ask.from)
    requestContext.set('asked', ask.text)
    rooms.setTeammate(roomId, 'thinking')
  }
  const agent = mastra.getAgentById('teammate')
  const model = await modelId(agent)
  const found = requestContext.get('found')
  try {
    await timedCall(roomId, 'teammate', model, async abortSignal => {
      const stream = await agent.stream([{ role: 'user', content }], {
        requestContext,
        maxSteps: 6,
        providerOptions: modelOptions(model, env.OPENROOM_TEAMMATE_EFFORT),
        abortSignal,
      })
      const tools: string[] = []
      for await (const chunk of stream.fullStream) {
        if (chunk.type === 'tool-call') tools.push(chunk.payload.toolName)
        // the pages search really returned: `suggest` only keeps links from this list
        if (chunk.type === 'source' && chunk.payload.url) found.set(chunk.payload.url, chunk.payload.title ?? '')
        if (chunk.type === 'tool-call' && /search/.test(chunk.payload.toolName)) rooms.setTeammate(roomId, 'searching')
        if (chunk.type === 'tool-call' && chunk.payload.toolName === 'suggest') rooms.setTeammate(roomId, 'idle')
        if (chunk.type === 'error') throw chunk.payload.error
        if (chunk.type === 'abort') throw new Error('teammate run aborted (timed out)')
      }
      return { result: undefined, usage: await stream.totalUsage, tools }
    }, { ask: ask?.id, waitedMs: waited(ask?.createdAt), lines: room.segments.length })
  } catch (err) {
    // A run can fail after `suggest` already posted (e.g. a later step is rejected by
    // the API). The answer is out, so count the ask as answered: retrying would post
    // the same answer twice.
    if (!requestContext.get('posted').length) throw err
    log(roomId, 'teammate', { event: 'failed after posting', ask: ask?.id, error: String((err as Error)?.message ?? err).slice(0, 200) })
  } finally {
    rooms.setTeammate(roomId, 'idle')
  }

  // ── apply: `suggest` already posted to the panel; a spoken question gets its answer in the call too ──
  const posted = requestContext.get('posted')
  if (ask?.spoken) {
    for (const s of posted) {
      // the source's title, never its link: a link in the call's chat is too easy to abuse
      const source = s.sources[0] ? ` (source: ${s.sources[0].title})` : ''
      await postChat(`Claude: ${s.title}. ${s.text}${source}`.slice(0, 500))
    }
  }
  return posted
}
