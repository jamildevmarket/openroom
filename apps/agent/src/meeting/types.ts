import type { TranscriptSegment } from '@openroom/shared'

/**
 * Everything openroom needs from a meeting: a transcript coming in, and one way
 * to post a message in the call's chat. Each backend (mock, Vexa, Recall)
 * implements this, so the rest of the app doesn't care how the bot got in.
 */
export interface MeetingSource {
  /** Join the call (or start replaying) and begin emitting segments. */
  start(): Promise<void>
  /**
   * Pick up a bot that is already in the call, after the server restarted.
   * Sources that can't (the mock replay) leave this out.
   */
  resume?(): Promise<void>
  /** Post a message in the meeting chat (the board link, and answers to spoken questions). */
  postChat(text: string): Promise<void>
  /**
   * The meeting is ending: stop taking speech now. Leaving (stop) comes later,
   * after Claude's last pass; a source that needs no warning leaves this out.
   */
  stopListening?(): void
  /** Leave the call. Only a bot this source started (or resumed) is told to leave. */
  stop(): Promise<void>
  /** The provider's id for the bot, saved on the room so a restart can find it. */
  readonly botId?: string
}

export interface MeetingCallbacks {
  onSegment(segment: TranscriptSegment): void
  onJoined(): void
  /** a short line on why the bot isn't in yet, or that the feed is in trouble; undefined clears it */
  onNotice?(notice: string | undefined): void
  onEnded(): void
}

/**
 * Call `fn` every `ms`, one call at a time: the next starts `ms` after the last
 * one finished, so a slow provider never piles up requests. Returns a stop function.
 */
export function every(ms: number, fn: () => Promise<void>) {
  let stopped = false
  let timer: NodeJS.Timeout | undefined
  const tick = async () => {
    try {
      await fn()
    } finally {
      if (!stopped) timer = setTimeout(tick, ms)
    }
  }
  timer = setTimeout(tick, ms)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

/** Outbound requests to a provider give up after this long. */
export const FETCH_TIMEOUT_MS = 10_000

/**
 * A reason a meeting couldn't start that is safe to show people ("Not a Google
 * Meet link"). Anything else becomes a generic message: provider and file
 * system errors stay in the server log.
 */
export class StartError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 502 | 503 = 400,
  ) {
    super(message)
  }
}
