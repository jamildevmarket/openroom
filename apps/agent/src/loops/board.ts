import type { Mastra } from '@mastra/core'
import { RequestContext } from '@mastra/core/request-context'
import { DIAGRAM_LIMITS, type Note } from '@openroom/shared'
import { env } from '../env.ts'
import type { BoardRequestContext } from '../mastra/tools/board-tools.ts'
import { rooms } from '../room/store.ts'
import { modelOptions, modelId, timedCall, waited } from './model.ts'
import { liveNotes, newestFirstFit, noteText, quoted, selectionBlock, text, today, transcriptParts } from './transcript.ts'
import type { Ask } from './types.ts'

/**
 * The board agent: Opus with board tools keeps the structure of the board:
 * the agenda, a small diagram per subject, comparisons, the timeline.
 *
 *   trigger  every ~25 s when there's new speech, right away when someone
 *            asks for a change to the board ("Claude, draw …", or typed), and
 *            once more at the end (the controller schedules it: one run at a
 *            time, asks in order)
 *   prompt   whole transcript blocks (cached), then the notes, the newest
 *            lines, the board and the request (see transcript.ts)
 *   call     Opus, streaming tool calls, 90 s deadline
 *   apply    each tool call edits the room as it happens (mastra/tools/board-tools.ts)
 */

/** the whole meeting up to 600 lines; past that the newest 400–600, sliding 200 at a time (each slide rewrites the cache once) */
const WINDOW = { keep: 400, step: 200 }
/** the notes list is cut to its newest notes past this size, so a long meeting can't grow the prompt without end */
const NOTES_CHARS = 16_000

export async function runBoardAgent(mastra: Mastra, roomId: string, ask?: Ask) {
  const room = rooms.get(roomId)
  if (!room) return

  // ── prompt ──
  // Stable first, changing last (transcript.ts): the whole transcript blocks
  // end in the cache marker; the notes, the newest lines, the board, today's
  // date and the request all change from run to run, so they come after it.
  const { diagrams, ...rest } = room.board
  const board = {
    ...rest,
    // what the model needs of each diagram: no layout, and how much room is left in it
    diagrams: diagrams.map(({ id, topicId, title, nodes, edges }) => ({
      id,
      topicId,
      title,
      boxes: `${nodes.length} of ${DIAGRAM_LIMITS.nodes}`,
      nodes: nodes.map(({ x, y, ...n }) => n),
      edges,
    })),
  }
  const label = (n: Note) =>
    [n.kind, n.value, noteText(n), n.owner && `owner ${n.owner}`, n.answer && `answered: ${n.answer.text}`]
      .filter(Boolean)
      .join(' · ')
  const notes = liveNotes(room.notes)
  const { whole, latest } = transcriptParts(room.segments.filter(s => s.final), WINDOW)
  const content = [
    ...whole,
    text(
      [
        'Notes taken so far (id, kind, text), oldest first:',
        ...(notes.length ? newestFirstFit(notes.map(n => `- [${n.id}] ${label(n)}`), NOTES_CHARS, 'notes') : ['(none)']),
      ].join('\n'),
    ),
    ...latest,
    text(
      [
        `Board now: <board>${JSON.stringify(board)}</board>`,
        today(room),
        ask
          ? [`${ask.from} asked you${ask.spoken ? ' out loud' : ' (typed on the board)'}: ${quoted(ask.from, ask.text)}`, selectionBlock(ask.selection)]
              .filter(Boolean)
              .join('\n')
          : 'Update the board if something new happened.',
      ].join('\n\n'),
    ),
  ]

  // ── call ──
  const requestContext = new RequestContext<BoardRequestContext>()
  requestContext.set('roomId', roomId)
  const agent = mastra.getAgentById('board-agent')
  const model = await modelId(agent)
  rooms.setStatus(roomId, 'thinking')
  try {
    await timedCall(roomId, 'board agent', model, async abortSignal => {
      const stream = await agent.stream([{ role: 'user', content }], {
        requestContext,
        maxSteps: 24,
        providerOptions: modelOptions(model, env.OPENROOM_BOARD_EFFORT),
        abortSignal,
      })
      // ── apply: the tools edit the room as they're called; we just show it ──
      const tools: string[] = []
      for await (const chunk of stream.fullStream) {
        if (chunk.type === 'tool-call') {
          tools.push(chunk.payload.toolName)
          rooms.setStatus(roomId, 'drawing')
        }
        if (chunk.type === 'error') throw chunk.payload.error
        if (chunk.type === 'abort') throw new Error('board agent run aborted (timed out)')
      }
      return { result: undefined, usage: await stream.totalUsage, tools }
    }, { ask: ask?.id, waitedMs: waited(ask?.createdAt), lines: room.segments.length, notes: notes.length })
  } finally {
    rooms.doneWorking(roomId)
  }
}
