import { type Effort, providerOf } from '../env.ts'
import { errorText, log, runId, usageFields } from '../log.ts'

/**
 * Small things every loop needs when it calls a model.
 */

/** How long a call may take before we give up on it. A hung request must never stall a loop for good. */
export const TIMEOUT_MS = {
  highlighter: 20_000,
  'board agent': 90_000,
  teammate: 90_000,
} as const

/**
 * Provider options for a call, for whichever provider the model is on.
 * Claude: effort, and for Opus and Sonnet the server-side fallback (if a safety
 * classifier declines a request, it's retried on another model instead of the
 * board silently not updating; Haiku has no server-side fallback).
 * OpenAI: reasoning effort (it has no "max", so max becomes xhigh).
 * Google: the provider's defaults.
 */
export function modelOptions(model: string, effort: Effort): Record<string, Record<string, string | string[]>> {
  const provider = providerOf(model)
  if (provider === 'anthropic') {
    return {
      anthropic: {
        effort,
        ...(/haiku/.test(model) ? {} : { fallbacks: 'default' as const, anthropicBeta: ['server-side-fallback-2026-07-01'] }),
      },
    }
  }
  if (provider === 'openai') return { openai: { reasoningEffort: effort === 'max' ? 'xhigh' : effort } }
  return {}
}

/** The model id an agent is set to ("anthropic/claude-opus-5-5", "openai/gpt-6-luna"). */
export async function modelId(agent: { getModel(): Promise<{ modelId: string }> | { modelId: string } }) {
  return String((await agent.getModel()).modelId)
}

/** Why a call failed, in a few words people in the call can read (no provider text, no secrets). */
export function failureReason(err: unknown): string {
  const text = err instanceof Error ? `${err.name} ${err.message}` : String(err)
  if (/abort|timeout|timed out/i.test(text)) return 'timed out'
  if (/\b429\b|rate.?limit/i.test(text)) return 'rate limited'
  if (/\b401\b|\b403\b|api.?key|authentication/i.test(text)) return 'API key rejected'
  if (/credit|balance|billing/i.test(text)) return 'out of credit'
  if (/\b5\d\d\b|overloaded/i.test(text)) return 'Claude is overloaded'
  if (/fetch failed|ECONN|ENOTFOUND|network/i.test(text)) return 'network error'
  return 'unexpected error'
}

type LoopName = keyof typeof TIMEOUT_MS

/**
 * Run one model call with a deadline, and log it as one line: room, loop, run
 * id, model, time, tokens (cache reads and writes too), tool calls, outcome,
 * plus the caller's `fields` (how long the work waited in the queue, which ask).
 * Throws when the call fails or times out, so the caller can retry.
 */
export async function timedCall<T>(
  roomId: string,
  loop: LoopName,
  model: string,
  call: (abortSignal: AbortSignal) => Promise<{ result: T; usage?: unknown; tools?: string[] }>,
  fields: Record<string, unknown> = {},
): Promise<T> {
  const run = runId()
  const t0 = Date.now()
  try {
    const { result, usage, tools } = await call(AbortSignal.timeout(TIMEOUT_MS[loop]))
    log(roomId, loop, { run, model, ...fields, ms: Date.now() - t0, ...usageFields(usage), tools, outcome: 'ok' })
    return result
  } catch (err) {
    log(roomId, loop, { run, model, ...fields, ms: Date.now() - t0, outcome: 'error', reason: failureReason(err), error: errorText(err) })
    throw err
  }
}

/** For the log: how long a piece of work waited before its call started. */
export const waited = (since: number | undefined) => (since ? Date.now() - since : undefined)
