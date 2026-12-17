'use client'

/**
 * Captures a meeting's audio on this device and streams it to the agent
 * (apps/agent/src/meeting/device.ts), which transcribes it. No bot joins the call.
 *
 *   split  the microphone (you) + the sound of the meeting's tab (everyone else),
 *          sent as two channels so the transcript can tell you from them
 *   mic    the microphone only: a meeting in a room, around this laptop
 *
 * The audio goes out as 16 kHz, 16-bit PCM in ~100 ms chunks over the
 * whiteboard socket's origin (/sync/audio/<roomId>). A dropped socket is
 * reconnected; the close codes below stop for good.
 */

export type CaptureLayout = 'split' | 'mic'

export type CaptureState =
  | { kind: 'starting' }
  /** the socket is (re)connecting, or the server is (re)connecting to the transcription service */
  | { kind: 'connecting' }
  | { kind: 'live' }
  | { kind: 'stopped'; reason: string; busyBy?: string }

const SAMPLE_RATE = 16_000
const CHUNK_FRAMES = SAMPLE_RATE / 10
const RECONNECT_MS = [1_000, 2_000, 5_000, 10_000]
/** chunks kept while the socket reconnects (~5 s) */
const MAX_QUEUED = 50
/** same codes as AUDIO_CLOSE on the agent; 4099 is tldraw's "signed out / not found" */
const CLOSE = { ended: 4004, busy: 4009, takenOver: 4001, refused: 4099 }

/** Whether this browser can capture a meeting tab's sound (desktop Chrome and Edge can). */
export const canCaptureTab = () =>
  typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getDisplayMedia) && !/Mobi|Android/i.test(navigator.userAgent)

/**
 * Downmixes nothing (the graph already did), resamples each channel to 16 kHz
 * and posts interleaved Int16 chunks. Runs in the audio thread.
 */
const WORKLET = `
class PcmChunks extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.channels = options.processorOptions.channels
    this.step = sampleRate / ${SAMPLE_RATE}
    this.pos = 0
    this.last = new Float32Array(this.channels)
    this.out = new Int16Array(${CHUNK_FRAMES} * this.channels)
    this.n = 0
  }
  process(inputs) {
    const input = inputs[0]
    const frames = input[0] ? input[0].length : 128
    const ch = c => input[c] || input[0]
    // linear interpolation between the previous block's last sample and this block
    while (this.pos < frames) {
      const i = Math.floor(this.pos), f = this.pos - i
      for (let c = 0; c < this.channels; c++) {
        const data = ch(c)
        const a = data ? (i === 0 ? this.last[c] : data[i - 1]) : 0
        const b = data ? data[i] : 0
        const v = Math.max(-1, Math.min(1, a + (b - a) * f))
        this.out[this.n * this.channels + c] = v < 0 ? v * 0x8000 : v * 0x7fff
      }
      if (++this.n === ${CHUNK_FRAMES}) {
        this.port.postMessage(this.out.buffer, [this.out.buffer])
        this.out = new Int16Array(${CHUNK_FRAMES} * this.channels)
        this.n = 0
      }
      this.pos += this.step
    }
    this.pos -= frames
    for (let c = 0; c < this.channels; c++) {
      const data = ch(c)
      this.last[c] = data ? data[frames - 1] : 0
    }
    return true
  }
}
registerProcessor('openroom-pcm', PcmChunks)
`

export class MeetingCapture {
  private streams: MediaStream[] = []
  private ctx?: AudioContext
  private analysers: AnalyserNode[] = []
  private ws?: WebSocket
  private queue: ArrayBuffer[] = []
  private attempts = 0
  private retryTimer?: ReturnType<typeof setTimeout>
  private stopped = false
  private sample = new Float32Array(1024)

  constructor(
    private opts: { roomId: string; name: string; layout: CaptureLayout; takeover: boolean },
    private onState: (state: CaptureState) => void,
  ) {}

  /** Ask for the microphone (and the tab), then start streaming. Call it from a click. */
  async start() {
    this.onState({ kind: 'starting' })
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      })
      this.streams.push(mic)
      let tab: MediaStream | undefined
      if (this.opts.layout === 'split') {
        tab = await navigator.mediaDevices.getDisplayMedia({
          // Chrome only shares sound along with a picture; the picture is dropped right away
          video: true,
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          // offer tabs and the whole screen (with system sound on Windows), not this tab
          selfBrowserSurface: 'exclude',
          systemAudio: 'include',
          surfaceSwitching: 'include',
          preferCurrentTab: false,
        } as DisplayMediaStreamOptions)
        this.streams.push(tab)
        for (const track of tab.getVideoTracks()) track.stop()
        if (!tab.getAudioTracks().length) {
          throw new Error('No sound was shared. Choose the meeting’s tab and turn on “Also share tab audio”.')
        }
      }
      if (this.stopped) return this.release()
      for (const track of this.streams.flatMap(s => s.getAudioTracks())) {
        track.addEventListener('ended', () =>
          this.stop(track.kind === 'audio' && tab?.getAudioTracks().includes(track) ? 'Tab sharing stopped.' : 'The microphone stopped.'),
        )
      }
      await this.buildGraph(mic, tab)
      this.connect()
    } catch (err) {
      this.stop(describe(err))
    }
  }

  /** How loud each channel is right now, 0–1: [microphone, meeting]. */
  levels(): number[] {
    return this.analysers.map(a => {
      a.getFloatTimeDomainData(this.sample)
      let sum = 0
      for (const v of this.sample) sum += v * v
      // speech sits around 0.02–0.2 RMS: stretch it so the meter moves
      return Math.min(1, Math.sqrt(sum / this.sample.length) * 6)
    })
  }

  stop(reason = 'Stopped.', busyBy?: string) {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.retryTimer)
    this.ws?.close(1000, 'stopped')
    this.ws = undefined
    this.release()
    this.onState({ kind: 'stopped', reason, busyBy })
  }

  private release() {
    for (const s of this.streams) for (const t of s.getTracks()) t.stop()
    this.streams = []
    void this.ctx?.close().catch(() => {})
    this.ctx = undefined
    this.analysers = []
  }

  private async buildGraph(mic: MediaStream, tab?: MediaStream) {
    const ctx = new AudioContext()
    this.ctx = ctx
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }))
    try {
      await ctx.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }
    const mono = (stream: MediaStream) => {
      const gain = new GainNode(ctx, { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' })
      ctx.createMediaStreamSource(stream).connect(gain)
      const analyser = new AnalyserNode(ctx, { fftSize: 1024 })
      gain.connect(analyser)
      this.analysers.push(analyser)
      return gain
    }
    const channels = tab ? 2 : 1
    const pcm = new AudioWorkletNode(ctx, 'openroom-pcm', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: channels,
      channelCountMode: 'explicit',
      channelInterpretation: 'discrete',
      processorOptions: { channels },
    })
    if (tab) {
      const merger = new ChannelMergerNode(ctx, { numberOfInputs: 2 })
      mono(mic).connect(merger, 0, 0)
      mono(tab).connect(merger, 0, 1)
      merger.connect(pcm)
    } else {
      mono(mic).connect(pcm)
    }
    pcm.port.onmessage = e => this.send(e.data as ArrayBuffer)
    if (ctx.state === 'suspended') await ctx.resume()
  }

  private send(chunk: ArrayBuffer) {
    if (this.ws?.readyState === WebSocket.OPEN) return this.ws.send(chunk)
    this.queue.push(chunk)
    if (this.queue.length > MAX_QUEUED) this.queue.shift()
  }

  private connect() {
    if (this.stopped) return
    this.onState({ kind: 'connecting' })
    const params = new URLSearchParams({ layout: this.opts.layout, name: this.opts.name })
    // our own reconnect may find the server still holding the old socket: take it back
    if (this.opts.takeover || this.attempts > 0) params.set('takeover', '1')
    const ws = new WebSocket(
      `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/sync/audio/${this.opts.roomId}?${params}`,
    )
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    ws.onopen = () => {
      for (const chunk of this.queue) ws.send(chunk)
      this.queue = []
    }
    ws.onmessage = e => {
      if (typeof e.data !== 'string') return
      try {
        const msg = JSON.parse(e.data) as { type?: string }
        if (msg.type === 'transcribing') {
          this.attempts = 0
          this.onState({ kind: 'live' })
        } else if (msg.type === 'reconnecting') this.onState({ kind: 'connecting' })
      } catch {}
    }
    ws.onclose = e => {
      if (this.ws !== ws || this.stopped) return
      this.ws = undefined
      if (e.code === CLOSE.ended) return this.stop('The meeting has ended.')
      if (e.code === CLOSE.busy) return this.stop(`${e.reason || 'Someone'} is already capturing this meeting.`, e.reason || 'Someone')
      if (e.code === CLOSE.takenOver) return this.stop(`${e.reason || 'Someone else'} took over capturing.`)
      if (e.code === CLOSE.refused) return this.stop('You’re signed out. Reload the page to sign in again.')
      const delay = RECONNECT_MS[Math.min(this.attempts++, RECONNECT_MS.length - 1)]
      this.onState({ kind: 'connecting' })
      this.retryTimer = setTimeout(() => this.connect(), delay)
    }
  }
}

/** A capture error, said plainly. */
function describe(err: unknown) {
  if (err instanceof DOMException) {
    if (err.name === 'NotAllowedError') return 'Permission was denied. Allow the microphone (and sharing the meeting tab) to capture.'
    if (err.name === 'NotFoundError') return 'No microphone was found.'
    if (err.name === 'NotReadableError') return 'The microphone is busy in another app.'
    if (err.name === 'AbortError') return 'Sharing was cancelled.'
  }
  return err instanceof Error ? err.message : 'Couldn’t start capturing.'
}
