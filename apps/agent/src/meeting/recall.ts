import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { normalizeMeetUrl } from '@openroom/shared'
import { env } from '../env.ts'
import { errorText, log } from '../log.ts'
import { every, FETCH_TIMEOUT_MS, StartError, type MeetingCallbacks, type MeetingSource } from './types.ts'

/**
 * Recall.ai (recall.ai): a hosted bot that joins Google Meet, Zoom or Teams and
 * streams the audio to a real-time speech engine. We use Deepgram Nova-3 with
 * `language: "multi"`, which follows people switching between English and
 * Russian mid-sentence. Recall's own engine only does mixed languages in batches
 * every few minutes, so it's no good for a live board.
 *
 * Setup: a Recall account (RECALL_API_KEY, and RECALL_REGION if it isn't
 * us-west-2), with a Deepgram key added under Transcription in Recall's
 * dashboard for the same region.
 *
 * Flow (docs.recall.ai):
 *   POST /api/v1/bot/                         join, with a webhook for transcript events
 *   GET  /api/v1/bot/{id}/                    status_changes: joining_call → in_waiting_room → in_call_recording → done
 *   POST /api/v1/bot/{id}/send_chat_message/  the board link in the call's chat
 *   POST /api/v1/bot/{id}/leave_call/
 *
 * Transcript lines arrive at /hooks/recall/{room}?token=… on the web app (public),
 * which forwards them here: `transcript.partial_data` while someone is talking,
 * `transcript.data` once the sentence is final. Every payload is parsed before
 * it touches the room, and a final line delivered twice is only used once.
 */

// What we read from Recall. Anything else in the payloads is ignored.
const Word = z.object({ text: z.string(), start_timestamp: z.object({ relative: z.number() }).nullish() })
const TranscriptEvent = z.object({
  event: z.enum(['transcript.data', 'transcript.partial_data']),
  data: z.object({
    data: z.object({
      words: z.array(Word),
      participant: z.object({ id: z.number(), name: z.string().nullish() }).nullish(),
    }),
    bot: z.object({ id: z.string() }).nullish(),
  }),
})
const Bot = z.object({
  id: z.string(),
  status_changes: z.array(z.object({ code: z.string(), sub_code: z.string().nullish() })).default([]),
})

const STATUS_MS = 3000
/** Leave once everyone else has gone for this long (seconds). */
const LEFT_ALONE_S = 120
/** Status checks that may fail in a row before the room is told. */
const FAILURES_BEFORE_NOTICE = 5
/** Final lines remembered for de-duplication. */
const SEEN_MAX = 2000

/** The secret in a room's webhook URL, so only Recall (who we gave it to) can post lines. */
export const recallToken = (roomId: string) =>
  createHmac('sha256', env.RECALL_API_KEY ?? '').update(`openroom:${roomId}`).digest('hex').slice(0, 32)

/** Compare a webhook's token in constant time. */
export function recallTokenOk(roomId: string, token: string | undefined) {
  if (!env.RECALL_API_KEY || !token) return false
  const want = Buffer.from(recallToken(roomId))
  const got = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

export class RecallMeeting implements MeetingSource {
  private base = `https://${env.RECALL_REGION}.recall.ai/api/v1`
  private meetingUrl: string
  private stopPolling?: () => void
  private joined = false
  private ended = false
  private failures = 0
  private seen = new Set<string>()

  constructor(
    private cb: MeetingCallbacks,
    meetingUrl: string,
    private roomId: string,
    /** set when picking up a bot after a restart */
    public botId?: string,
  ) {
    if (!env.RECALL_API_KEY) throw new StartError('Recall isn’t set up on the server (RECALL_API_KEY)', 503)
    const url = normalizeMeetUrl(meetingUrl)
    if (!url) throw new StartError('Not a Google Meet link')
    this.meetingUrl = url
  }

  async start() {
    let bot: z.infer<typeof Bot>
    try {
      bot = Bot.parse(
        await this.api('POST', '/bot/', {
          meeting_url: this.meetingUrl,
          bot_name: 'openroom',
          recording_config: {
            transcript: {
              provider: {
                deepgram_streaming: {
                  model: 'nova-3',
                  // multi: several languages, switching mid-sentence (set to ar, en, tr… for one language)
                  language: env.OPENROOM_TRANSCRIPT_LANGUAGE,
                  interim_results: true, // words while someone is still talking
                  keyterm: ['Claude', 'openroom'], // so "Claude, …" isn't heard as "cloud"
                },
              },
              // one audio stream per person where Meet allows it: names come for free
              diarization: { use_separate_streams_when_available: true },
            },
            realtime_endpoints: [
              {
                type: 'webhook',
                // RECALL_WEBHOOK_URL: a host that doesn't block Recall's servers (Cloudflare's bot protection does)
                url: `${env.RECALL_WEBHOOK_URL ?? env.PUBLIC_BOARD_URL}/hooks/recall/${this.roomId}?token=${recallToken(this.roomId)}`,
                events: ['transcript.data', 'transcript.partial_data'],
              },
            ],
          },
          automatic_leave: { everyone_left_timeout: { timeout: LEFT_ALONE_S } },
        }),
      )
    } catch (err) {
      log(this.roomId, 'recall', { event: 'start failed', error: errorText(err) })
      throw new StartError('Recall refused the bot. Check the link and that the call has started.', 502)
    }
    this.botId = bot.id
    log(this.roomId, 'recall', { event: 'bot created', botId: bot.id })
    this.cb.onNotice?.('Bot is on its way into the call')
    this.stopPolling = every(STATUS_MS, () => this.pollStatus())
  }

  /** After a restart: the bot is still in the call; check it's alive, then follow it again. */
  async resume() {
    if (!this.botId) throw new Error('no bot to resume')
    const bot = Bot.parse(await this.api('GET', `/bot/${this.botId}/`))
    const code = bot.status_changes.at(-1)?.code
    if (bot.id !== this.botId || code === 'done' || code === 'call_ended' || code === 'fatal') {
      throw new Error(`the bot is no longer in the call (${code ?? 'unknown'})`)
    }
    this.joined = code === 'in_call_recording' || code === 'in_call_not_recording'
    this.stopPolling = every(STATUS_MS, () => this.pollStatus())
    log(this.roomId, 'recall', { event: 'resumed', botId: this.botId, status: code })
  }

  async postChat(text: string) {
    if (!this.botId) return
    await this.api('POST', `/bot/${this.botId}/send_chat_message/`, { to: 'everyone', message: text }).catch(err =>
      log(this.roomId, 'recall', { event: 'chat failed', error: errorText(err) }),
    )
  }

  async stop() {
    this.ended = true
    this.stopPolling?.()
    if (this.botId) {
      await this.api('POST', `/bot/${this.botId}/leave_call/`).catch(err =>
        log(this.roomId, 'recall', { event: 'leave failed', error: errorText(err) }),
      )
    }
  }

  /** A transcript event Recall posted to our webhook. Returns false when it wasn't one we use. */
  handleEvent(body: unknown) {
    if (this.ended) return false
    const parsed = TranscriptEvent.safeParse(body)
    if (!parsed.success) {
      log(this.roomId, 'recall', { event: 'webhook ignored', reason: 'unexpected payload', issues: parsed.error.issues.length })
      return false
    }
    const { event, data } = parsed.data
    if (data.bot?.id && this.botId && data.bot.id !== this.botId) {
      log(this.roomId, 'recall', { event: 'webhook ignored', reason: 'another bot' })
      return false
    }
    const { words, participant } = data.data
    if (!words.length) return false
    this.markJoined() // speech is coming in, so the bot is in the call

    const speaker = participant?.name?.trim() || 'Someone'
    const who = String(participant?.id ?? speaker)
    const text = words
      .map(w => w.text)
      .join(' ')
      .replace(/\s+([,.!?;:…])/g, '$1')
      .trim()
    const startMs = Math.round((words[0]?.start_timestamp?.relative ?? 0) * 1000)
    const live = `live:${who}`

    if (event === 'transcript.partial_data') {
      // one grey line per speaker, rewritten as they talk
      this.cb.onSegment({ id: live, speaker, text, startMs, final: false })
      return true
    }
    if (!text) return false
    // Recall retries deliveries: the same speaker, start and words is the same line.
    // A revised line (different words) gets its own id.
    const id = `r-${who}-${startMs}-${createHash('sha1').update(text).digest('hex').slice(0, 8)}`
    if (this.seen.has(id)) return false
    this.seen.add(id)
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value!)
    this.cb.onSegment({ id: live, speaker, text: '', startMs, final: false })
    this.cb.onSegment({ id, speaker, text, startMs, final: true })
    return true
  }

  private async pollStatus() {
    if (this.ended || !this.botId) return
    let bot: z.infer<typeof Bot>
    try {
      bot = Bot.parse(await this.api('GET', `/bot/${this.botId}/`))
    } catch (err) {
      // a blip: try again; a long run of them is worth telling the room
      if (++this.failures === FAILURES_BEFORE_NOTICE) {
        log(this.roomId, 'recall', { event: 'status failing', error: errorText(err) })
        this.cb.onNotice?.('Can’t reach Recall to check on the bot · still trying')
      }
      return
    }
    if (this.ended) return // stopped while we waited
    if (this.failures >= FAILURES_BEFORE_NOTICE) this.cb.onNotice?.(undefined)
    this.failures = 0
    if (bot.id !== this.botId) return
    const last = bot.status_changes.at(-1)
    switch (last?.code) {
      case 'joining_call':
        this.cb.onNotice?.('Bot is joining the call')
        break
      case 'in_waiting_room':
        this.cb.onNotice?.('Waiting in the lobby · admit “openroom” in Meet')
        break
      case 'in_call_not_recording':
      case 'in_call_recording':
        this.markJoined()
        break
      case 'fatal':
        log(this.roomId, 'recall', { event: 'bot failed', subCode: last.sub_code })
        this.cb.onNotice?.(`The bot couldn’t stay in the call${last.sub_code ? ` (${last.sub_code.replaceAll('_', ' ')})` : ''}`)
        this.finish()
        break
      case 'call_ended':
      case 'done':
        this.finish()
        break
    }
  }

  private markJoined() {
    if (this.joined) return
    this.joined = true
    this.cb.onJoined()
  }

  private finish() {
    if (this.ended) return
    this.ended = true
    this.stopPolling?.()
    this.cb.onEnded()
  }

  private async api(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Token ${env.RECALL_API_KEY}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    // the status only: Recall's error body can echo our request, webhook token included
    if (!res.ok) throw new Error(`Recall ${method} ${path.replace(/\/bot\/[^/]+/, '/bot/…')}: ${res.status}`)
    const text = await res.text()
    return text ? JSON.parse(text) : {}
  }
}
