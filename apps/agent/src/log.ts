import { appendFile, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { env } from './env.ts'

/**
 * One JSON line per thing worth knowing later: which meeting, which loop,
 * which run, what it cost, how long it took and how it ended. Printed to
 * stdout (Railway's logs) and appended to <data dir>/logs/<room>.jsonl, so
 * "why did Claude draw that?" has an answer after the call.
 *
 * Never log transcript text, board text or webhook URLs: the fields here are
 * ids, counts, timings and short error reasons.
 */

export type Loop = 'highlighter' | 'board agent' | 'teammate' | 'notes writer' | 'room' | 'recall' | 'vexa' | 'device' | 'mock' | 'canvas' | 'server'

/** A short id that ties together the lines of one model run. */
export const runId = () => randomUUID().slice(0, 8)

/**
 * Tokens a model call used, from Mastra's usage object (missing fields count as 0).
 * tokensIn is every input token, cache reads and writes included (the AI SDK's
 * total), so the uncached part is tokensIn - cacheRead - cacheWrite.
 */
export function usageFields(u: unknown) {
  const get = (o: unknown, k: string) => {
    const v = o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined
    return typeof v === 'number' ? v : undefined
  }
  const details = u && typeof u === 'object' ? (u as Record<string, unknown>).inputTokenDetails : undefined
  return {
    tokensIn: get(u, 'inputTokens') ?? 0,
    cacheRead: get(u, 'cachedInputTokens') ?? get(details, 'cacheReadTokens') ?? 0,
    cacheWrite: get(u, 'cacheCreationInputTokens') ?? get(details, 'cacheWriteTokens') ?? 0,
    tokensOut: get(u, 'outputTokens') ?? 0,
    reasoning: get(u, 'reasoningTokens') ?? 0,
  }
}

/** Strip secrets that can ride along in provider error messages (Recall echoes the webhook URL). */
export function redact(text: string) {
  return text
    .replace(/token=[^&\s"']+/gi, 'token=…')
    .replace(/(Token|Bearer)\s+[\w.-]+/g, '$1 …')
    .replace(/https?:\/\/[^\s"']*\/hooks\/[^\s"']*/g, '<webhook url>')
}

/** An error as one short line, safe to log. */
export const errorText = (err: unknown) => redact(err instanceof Error ? err.message : String(err)).slice(0, 300)

let dirReady: Promise<unknown> | undefined
const files = new Map<string, Promise<void>>()

export function log(roomId: string | undefined, loop: Loop, fields: Record<string, unknown>) {
  const line = JSON.stringify({ t: new Date().toISOString(), room: roomId, loop, ...fields })
  console.log(line)
  if (!roomId) return
  const dir = resolve(env.OPENROOM_DATA_DIR, 'logs')
  dirReady ??= mkdir(dir, { recursive: true })
  // one write at a time per file, so lines stay in order
  const prev = files.get(roomId) ?? dirReady.then(() => {})
  const next = prev
    .then(() => appendFile(join(dir, `${roomId}.jsonl`), `${line}\n`))
    .catch(err => console.error('[log] could not write the room log:', errorText(err)))
  files.set(roomId, next)
  void next.finally(() => files.get(roomId) === next && files.delete(roomId))
}
