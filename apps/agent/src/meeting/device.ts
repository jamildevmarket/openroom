import type { IncomingMessage } from 'node:http'
import { WebSocket, type RawData } from 'ws'
import { z } from 'zod'
import type { TranscriptSegment } from '@openroom/shared'
import { env } from '../env.ts'
import { errorText, log } from '../log.ts'
import { StartError, type MeetingCallbacks, type MeetingSource } from './types.ts'

/**
 * No bot in the call: a browser on the room page captures the audio on its own
 * device and streams it here, and we pass it on to Deepgram's live API.
 *
 * The browser sends raw 16 kHz, 16-bit PCM over the whiteboard socket
 * (ws://…:4112/audio/<roomId>, reached through the web app's /sync path), in
 * one of two layouts:
 *
 *   split  two channels: 0 = this device's microphone (the person capturing,
 *          by the name they gave the board), 1 = the meeting tab's audio
 *          (everyone else, told apart by Deepgram's diarization as Speaker 1, 2…)
 *   mic    one channel, the microphone only: everyone in a room around one
 *          laptop, told apart by diarization
 *
 * Without headphones the microphone also hears the meeting through the
 * speakers. In the split layout a microphone line is held back a moment and
 * dropped if the meeting channel said the same words (`EchoFilter`).
 *
 * One device captures a meeting at a time; another can take over. The
 * meeting doesn't end when the device stops: the room says nobody is
 * capturing, and anyone can start again.
 *
 * Close codes the browser acts on: 4004 the meeting isn't capturable (ended,
 * deleted, not a device meeting), 4009 someone else is capturing,
 * 4001 someone else took over.
 */

export const AUDIO_SAMPLE_RATE = 16_000
export type AudioLayout = 'split' | 'mic'

export const AUDIO_CLOSE = { ended: 4004, busy: 4009, takenOver: 4001 } as const

/** a microphone line is held this long, in case the meeting channel says the same thing */
const ECHO_HOLD_MS = 2_500
/** two lines this far apart (ms of meeting time) can't be an echo of each other */
const ECHO_WINDOW_MS = 8_000
/** Deepgram closes a stream after ~10 s without data */
const KEEPALIVE_MS = 5_000
/** audio held while Deepgram is (re)connecting: ~5 s of two channels */
const MAX_BUFFERED_BYTES = 5 * AUDIO_SAMPLE_RATE * 2 * 2
/** after this long with nobody capturing, the room says so */
const IDLE_NOTICE_MS = 10_000
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000]

const WAITING = 'Waiting for audio · press Start capturing above the board'
const IDLE = 'Nobody is capturing audio · press Start capturing above the board'

// ── Deepgram's messages (only what we read) ──────────────────────────────────

const Word = z.object({
  word: z.string(),
  punctuated_word: z.string().optional(),
  start: z.number(),
  end: z.number(),
  speaker: z.number().optional(),
})
type Word = z.infer<typeof Word>
const DeepgramMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('Results'),
    channel_index: z.array(z.number()).optional(),
    is_final: z.boolean().optional(),
    speech_final: z.boolean().optional(),
    channel: z.object({ alternatives: z.array(z.object({ words: z.array(Word).default([]) })) }),
  }),
  z.object({ type: z.literal('UtteranceEnd'), channel: z.array(z.number()).optional() }),
  z.object({ type: z.literal('Metadata') }),
  z.object({ type: z.literal('SpeechStarted') }),
])

/** The live-transcription URL for a layout (nova-3, the same model Recall uses for us). */
export function deepgramUrl(layout: AudioLayout) {
  const params = new URLSearchParams({
    model: 'nova-3',
    language: env.OPENROOM_TRANSCRIPT_LANGUAGE,
    encoding: 'linear16',
    sample_rate: String(AUDIO_SAMPLE_RATE),
    channels: layout === 'split' ? '2' : '1',
    multichannel: layout === 'split' ? 'true' : 'false',
    diarize: 'true',
    punctuate: 'true',
    smart_format: 'true',
    interim_results: 'true',
    endpointing: '300',
    utterance_end_ms: '1000',
  })
  // so "Claude, …" isn't heard as "cloud"
  for (const term of ['Claude', 'openroom']) params.append('keyterm', term)
  return `${env.DEEPGRAM_API_URL}/v1/listen?${params}`
}

/** Text lowered to its words, for comparing two lines. */
const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/**
 * Whether two lines say the same thing, as an echo would: the same words in
 * the same order, give or take a few the two transcriptions heard differently.
 * A reply that reuses some of the words ("I can take the rollout plan" after
 * "Who owns the rollout plan?") is not the same.
 */
export function sameWords(a: string, b: string) {
  const [x, y] = [wordsOf(a), wordsOf(b)]
  if (!x.length || !y.length) return false
  if (Math.min(x.length, y.length) < 3) return x.join(' ') === y.join(' ')
  // longest common subsequence, over the longer line
  let prev = new Array<number>(y.length + 1).fill(0)
  for (const wx of x) {
    const row = [0]
    for (let j = 0; j < y.length; j++) row.push(wx === y[j] ? prev[j] + 1 : Math.max(prev[j + 1], row[j]))
    prev = row
  }
  return prev[y.length] / Math.max(x.length, y.length) >= 0.7
}

/**
 * Turns Deepgram's results into transcript lines: one grey live line per
 * channel while someone talks, and final lines once Deepgram marks the end of
 * what they said, split where the speaker changes.
 */
export class DeepgramLines {
  private finals = new Map<number, Word[]>()
  /** channels with a live line showing, and who it names */
  private live = new Map<number, string>()

  constructor(
    private emit: (segment: TranscriptSegment) => void,
    /** the name for a channel and Deepgram's speaker number in it */
    private name: (channel: number, speaker: number | undefined) => string,
    /** where this Deepgram stream starts on the meeting clock (ms) */
    private baseMs: number,
  ) {}

  /** One message from Deepgram. Returns false when it wasn't one we know. */
  handle(raw: unknown) {
    const parsed = DeepgramMessage.safeParse(raw)
    if (!parsed.success) return false
    const msg = parsed.data
    if (msg.type === 'UtteranceEnd') {
      const ch = msg.channel?.[0]
      for (const c of ch === undefined ? [...this.finals.keys()] : [ch]) this.flush(c)
      return true
    }
    if (msg.type !== 'Results') return true
    const ch = msg.channel_index?.[0] ?? 0
    const words = msg.channel.alternatives[0]?.words ?? []
    const done = this.finals.get(ch) ?? []
    if (msg.is_final) {
      done.push(...words)
      this.finals.set(ch, done)
      if (msg.speech_final) this.flush(ch)
      else this.showLive(ch, done)
    } else {
      this.showLive(ch, [...done, ...words])
    }
    return true
  }

  /** Everything still waiting becomes final (the stream is closing). */
  flushAll() {
    for (const ch of new Set([...this.finals.keys(), ...this.live.keys()])) this.flush(ch)
  }

  private showLive(ch: number, words: Word[]) {
    if (!words.length) return
    const speaker = this.name(ch, words.at(-1)?.speaker)
    this.live.set(ch, speaker)
    this.emit({
      id: `live:device-${ch}`,
      speaker,
      text: textOf(words),
      startMs: this.at(words[0]),
      final: false,
    })
  }

  private flush(ch: number) {
    const words = this.finals.get(ch) ?? []
    this.finals.delete(ch)
    const shown = this.live.get(ch)
    if (shown !== undefined) {
      this.live.delete(ch)
      this.emit({ id: `live:device-${ch}`, speaker: shown, text: '', startMs: this.at(words[0]), final: false })
    }
    // one line per run of the same speaker
    let run: Word[] = []
    const out = () => {
      if (!run.length) return
      const startMs = this.at(run[0])
      const text = textOf(run)
      if (text) this.emit({ id: `d-${ch}-${startMs}`, speaker: this.name(ch, run[0].speaker), text, startMs, final: true })
      run = []
    }
    for (const w of words) {
      if (run.length && w.speaker !== run[0].speaker) out()
      run.push(w)
    }
    out()
  }

  private at(word: Word | undefined) {
    return Math.max(0, Math.round(this.baseMs + (word?.start ?? 0) * 1000))
  }
}

const textOf = (words: Word[]) =>
  words
    .map(w => w.punctuated_word ?? w.word)
    .join(' ')
    .trim()

/**
 * In the split layout: holds microphone lines for a moment and drops the ones
 * the meeting channel also said (the speakers playing into the microphone).
 */
export class EchoFilter {
  private held: { segment: TranscriptSegment; timer: NodeJS.Timeout }[] = []
  private recent: TranscriptSegment[] = []
  dropped = 0

  constructor(
    private emit: (segment: TranscriptSegment) => void,
    private micChannel = 0,
  ) {}

  push(segment: TranscriptSegment) {
    const mic = segment.id.startsWith(`d-${this.micChannel}-`) || segment.id === `live:device-${this.micChannel}`
    if (!segment.final) return this.emit(segment)
    const near = (a: TranscriptSegment, b: TranscriptSegment) => Math.abs(a.startMs - b.startMs) <= ECHO_WINDOW_MS
    if (!mic) {
      // the meeting said it: a microphone line saying the same was the echo
      for (const h of [...this.held]) {
        if (near(h.segment, segment) && sameWords(h.segment.text, segment.text)) this.drop(h)
      }
      this.recent.push(segment)
      this.recent = this.recent.filter(s => near(s, segment))
      return this.emit(segment)
    }
    if (this.recent.some(s => near(s, segment) && sameWords(s.text, segment.text))) {
      this.dropped++
      return
    }
    const h = {
      segment,
      timer: setTimeout(() => {
        this.held = this.held.filter(x => x !== h)
        this.emit(segment)
      }, ECHO_HOLD_MS),
    }
    this.held.push(h)
  }

  /** Let everything held through now (the stream is closing). */
  release() {
    for (const h of this.held) {
      clearTimeout(h.timer)
      this.emit(h.segment)
    }
    this.held = []
  }

  private drop(h: (typeof this.held)[number]) {
    clearTimeout(h.timer)
    this.held = this.held.filter(x => x !== h)
    this.dropped++
  }
}

// ── The meeting source ───────────────────────────────────────────────────────

/** Device meetings by room, so the audio socket can find its meeting. */
const live = new Map<string, DeviceMeeting>()

type Capture = { ws: WebSocket; name: string; layout: AudioLayout }

export class DeviceMeeting implements MeetingSource {
  private capture?: Capture
  private deepgram?: WebSocket
  private lines?: DeepgramLines
  private echo?: EchoFilter
  /** Date.now() at 0 on the meeting clock, set when audio first arrives */
  private clockStart?: number
  private buffered: Buffer[] = []
  private bufferedBytes = 0
  private lastAudioAt = 0
  private keepAlive?: NodeJS.Timeout
  private idleTimer?: NodeJS.Timeout
  private reconnects = 0
  private reconnectTimer?: NodeJS.Timeout
  private joined = false
  private ended = false

  constructor(
    private cb: MeetingCallbacks,
    private roomId: string,
    /** after a restart: how far the meeting clock already got (ms) */
    private resumeAtMs = 0,
  ) {
    if (!env.DEEPGRAM_API_KEY) throw new StartError('Capturing from a device isn’t set up on the server (DEEPGRAM_API_KEY)', 503)
  }

  async start() {
    live.set(this.roomId, this)
    this.cb.onNotice?.(WAITING)
  }

  /** After a restart: the capturing browser reconnects by itself. */
  async resume() {
    this.joined = true // the room is already listening
    live.set(this.roomId, this)
    this.waitForCapture()
  }

  /** No meeting chat to post in: the board link is shared by hand, answers stay in the Claude tab. */
  async postChat() {}

  /** Ending: the capturing browser is told the meeting is over, and no other can start. */
  stopListening() {
    void this.stop()
  }

  async stop() {
    if (this.ended) return
    this.ended = true
    live.delete(this.roomId)
    clearTimeout(this.idleTimer)
    clearTimeout(this.reconnectTimer)
    this.closeDeepgram()
    this.capture?.ws.close(AUDIO_CLOSE.ended, 'meeting ended')
    this.capture = undefined
  }

  /** A browser opened the audio socket for this meeting. */
  attach(ws: WebSocket, opts: { name: string; layout: AudioLayout; takeover: boolean }) {
    if (this.ended) return ws.close(AUDIO_CLOSE.ended, 'meeting ended')
    if (this.capture && !opts.takeover) return ws.close(AUDIO_CLOSE.busy, this.capture.name || 'someone')
    if (this.capture) {
      const old = this.capture
      this.capture = undefined
      old.ws.close(AUDIO_CLOSE.takenOver, opts.name || 'someone')
      this.closeDeepgram()
    }
    const capture: Capture = { ws, ...opts }
    this.capture = capture
    clearTimeout(this.idleTimer)
    this.clockStart ??= Date.now() - this.resumeAtMs
    log(this.roomId, 'device', { event: 'capture started', layout: opts.layout, takeover: opts.takeover })

    ws.on('message', (data, binary) => {
      if (this.capture === capture && binary) this.audio(toBuffer(data))
    })
    ws.on('close', () => {
      if (this.capture !== capture) return
      this.capture = undefined
      log(this.roomId, 'device', { event: 'capture stopped' })
      this.closeDeepgram()
      this.waitForCapture()
    })
    ws.on('error', () => {})
    this.reconnects = 0
    this.openDeepgram()
    this.markJoined()
    this.cb.onNotice?.(undefined)
  }

  private audio(chunk: Buffer) {
    this.lastAudioAt = Date.now()
    if (this.deepgram?.readyState === WebSocket.OPEN) return this.deepgram.send(chunk)
    // Deepgram is (re)connecting: keep the latest few seconds
    this.buffered.push(chunk)
    this.bufferedBytes += chunk.byteLength
    while (this.bufferedBytes > MAX_BUFFERED_BYTES && this.buffered.length) this.bufferedBytes -= this.buffered.shift()!.byteLength
  }

  private openDeepgram() {
    const capture = this.capture
    if (!capture || this.ended) return
    const { layout, name } = capture
    const dg = new WebSocket(deepgramUrl(layout), { headers: { Authorization: `Token ${env.DEEPGRAM_API_KEY}` } })
    this.deepgram = dg
    const echo = layout === 'split' ? new EchoFilter(s => this.cb.onSegment(s)) : undefined
    const speakerName = (ch: number, speaker: number | undefined) => {
      if (layout === 'split' && ch === 0) return name || 'Me'
      return speaker === undefined ? 'Someone' : `Speaker ${speaker + 1}`
    }

    dg.on('open', () => {
      if (this.deepgram !== dg) return dg.close()
      this.echo = echo
      this.lines = new DeepgramLines(s => (echo ? echo.push(s) : this.cb.onSegment(s)), speakerName, Date.now() - this.clockStart!)
      for (const chunk of this.buffered) dg.send(chunk)
      this.buffered = []
      this.bufferedBytes = 0
      if (this.reconnects) this.cb.onNotice?.(undefined)
      this.reconnects = 0
      clearInterval(this.keepAlive)
      this.keepAlive = setInterval(() => {
        if (Date.now() - this.lastAudioAt >= KEEPALIVE_MS && dg.readyState === WebSocket.OPEN) dg.send(JSON.stringify({ type: 'KeepAlive' }))
      }, KEEPALIVE_MS)
      capture.ws.send(JSON.stringify({ type: 'transcribing' }))
      log(this.roomId, 'device', { event: 'deepgram connected', layout })
    })
    dg.on('message', (data, binary) => {
      if (this.deepgram !== dg || binary) return
      try {
        this.lines?.handle(JSON.parse(toBuffer(data).toString('utf8')))
      } catch {}
    })
    dg.on('unexpected-response', (_req, res) => {
      // the upgrade was refused: 401 is a bad key, 400 a setting Deepgram doesn't take
      log(this.roomId, 'device', { event: 'deepgram refused', status: res.statusCode })
      if (res.statusCode === 401 || res.statusCode === 403) {
        this.cb.onNotice?.('Deepgram refused the server’s key (DEEPGRAM_API_KEY)')
      }
      dg.terminate()
    })
    dg.on('error', err => log(this.roomId, 'device', { event: 'deepgram error', error: errorText(err) }))
    dg.on('close', code => {
      if (this.deepgram !== dg) return
      this.endStream()
      this.deepgram = undefined
      if (this.ended || this.capture !== capture) return
      // dropped while someone is still capturing: connect again
      const delay = RECONNECT_MS[Math.min(this.reconnects, RECONNECT_MS.length - 1)]
      if (++this.reconnects === 3) this.cb.onNotice?.('Lost the connection to the transcription service · reconnecting')
      log(this.roomId, 'device', { event: 'deepgram closed', code, retryInMs: delay })
      capture.ws.send(JSON.stringify({ type: 'reconnecting' }))
      this.reconnectTimer = setTimeout(() => this.openDeepgram(), delay)
    })
  }

  /** What Deepgram already said becomes final; held microphone lines go through. */
  private endStream() {
    clearInterval(this.keepAlive)
    this.lines?.flushAll()
    this.echo?.release()
    if (this.echo?.dropped) log(this.roomId, 'device', { event: 'echo lines dropped', count: this.echo.dropped })
    this.lines = undefined
    this.echo = undefined
  }

  private closeDeepgram() {
    clearTimeout(this.reconnectTimer)
    const dg = this.deepgram
    this.deepgram = undefined
    this.endStream()
    this.buffered = []
    this.bufferedBytes = 0
    if (!dg) return
    if (dg.readyState === WebSocket.OPEN) {
      // let Deepgram send what it still has, then hang up
      dg.send(JSON.stringify({ type: 'CloseStream' }))
      setTimeout(() => dg.terminate(), 2_000).unref()
    } else dg.terminate()
  }

  private waitForCapture() {
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (!this.capture && !this.ended) this.cb.onNotice?.(IDLE)
    }, IDLE_NOTICE_MS)
  }

  private markJoined() {
    if (this.joined) return
    this.joined = true
    this.cb.onJoined()
  }
}

const toBuffer = (data: RawData) =>
  Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)

/**
 * A browser opened /audio/<roomId> on the sync server (signed in already
 * checked there). Hand it to the room's device meeting, or close it.
 */
export function attachAudio(ws: WebSocket, req: IncomingMessage, roomId: string) {
  // (the socket was paused until we knew where it goes; a paused socket never reads the close reply)
  ws.resume()
  const meeting = live.get(roomId)
  if (!meeting) return ws.close(AUDIO_CLOSE.ended, 'not capturable')
  const url = new URL(req.url ?? '/', 'http://localhost')
  const layout: AudioLayout = url.searchParams.get('layout') === 'mic' ? 'mic' : 'split'
  const name = (url.searchParams.get('name') ?? '').trim().slice(0, 80)
  meeting.attach(ws, { name, layout, takeover: url.searchParams.get('takeover') === '1' })
}
