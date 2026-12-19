import { createTool } from '@mastra/core/tools'
import { z } from 'zod'
import { boardOps, type BoardOpName } from '../../room/board-ops.ts'
import { rooms } from '../../room/store.ts'

/**
 * The board agent's hands: one Mastra tool per board op (room/board-ops.ts).
 * Each tool edits the room in `requestContext.roomId`; the store re-runs the
 * diagram layouts, broadcasts the change and logs it as Claude's activity.
 * An op that can't do what was asked throws, and the model reads the error.
 */

const BoardRequestContext = z.object({ roomId: z.string() })
export type BoardRequestContext = z.infer<typeof BoardRequestContext>

const toTool = <N extends BoardOpName>(name: N) =>
  createTool({
    id: name,
    description: boardOps[name].description,
    inputSchema: boardOps[name].input,
    requestContextSchema: BoardRequestContext,
    execute: async (input, { requestContext }) => rooms.applyOp(requestContext.get('roomId'), name, input),
  })

export const boardTools = {
  set_topic: toTool('set_topic'),
  remove_topic: toTool('remove_topic'),
  set_diagram: toTool('set_diagram'),
  remove_diagram: toTool('remove_diagram'),
  upsert_node: toTool('upsert_node'),
  connect: toTool('connect'),
  disconnect: toTool('disconnect'),
  remove_node: toTool('remove_node'),
  set_comparison: toTool('set_comparison'),
  remove_comparison: toTool('remove_comparison'),
  add_milestone: toTool('add_milestone'),
  remove_milestone: toTool('remove_milestone'),
  resolve_question: toTool('resolve_question'),
} satisfies Record<BoardOpName, unknown>
