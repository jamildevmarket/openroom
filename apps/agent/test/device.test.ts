import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranscriptSegment } from '@openroom/shared'

// read at import
vi.hoisted(() => {
  process.env.DEEPGRAM_API_KEY = 'test-deepgram-key'
})

const { AUDIO_CLOSE, DeepgramLines, DeviceMeeting, EchoFilter, deepgramUrl, sameWords } = await import('../src/meeting/device.ts')

const w = (word: string, start: number, speaker?: number) => ({ word: word.toLowerCase(), punctuated_word: word, start, end: start + 0.3, speaker })
const results = (words: ReturnType<typeof w>[], o: { ch?: number; final?: boolean; speechFinal?: boolean } = {}) => ({
  type: 'Results',
  channel_index: [o.ch ?? 0, 2],
  is_final: o.final ?? false,
  speech_final: o.speechFinal ?? false,
  channel: { alternatives: [{ transcript: '', words }] },
})

function lines(baseMs = 0) {
  const out: TranscriptSegment[] = []
  const name = (ch: number, speaker?: number) => (ch === 0 ? 'Jamil' : `Speaker ${(speaker ?? 0) + 1}`)
  return { out, dl: new DeepgramLines(s => void out.push(s), name, baseMs) }
}

describe('Deepgram results → transcript lines', () => {
  it('a live line grows while someone talks, then one final line replaces it', () => {
    const { out, dl } = lines(10_000)
    dl.handle(results([w('We', 1), w('ship', 1.4)]))
    expect(out.at(-1)).toEqual({ id: 'live:device-0', speaker: 'Jamil', text: 'We ship', startMs: 11_000, final: false })
    dl.handle(results([w('We', 1), w('ship', 1.4)], { final: true }))
    dl.handle(results([w('Friday.', 1.8)]))
    expect(out.at(-1)?.text).toBe('We ship Friday.')
    dl.handle(results([w('Friday.', 1.8)], { final: true, speechFinal: true }))
    const [cleared, line] = out.slice(-2)
    expect(cleared).toMatchObject({ id: 'live:device-0', speaker: 'Jamil', text: '', final: false })
    expect(line).toEqual({ id: 'd-0-11000', speaker: 'Jamil', text: 'We ship Friday.', startMs: 11_000, final: true })
  })

  it('splits a final line where the speaker changes', () => {
    const { out, dl } = lines()
    dl.handle(results([w('Yes.', 1, 0), w('No,', 2, 1), w('wait.', 2.3, 1)], { ch: 1, final: true, speechFinal: true }))
    const finals = out.filter(s => s.final)
    expect(finals.map(s => [s.speaker, s.text])).toEqual([
      ['Speaker 1', 'Yes.'],
      ['Speaker 2', 'No, wait.'],
    ])
  })

  it('an utterance end finishes that channel only; flushAll finishes the rest', () => {
    const { out, dl } = lines()
    dl.handle(results([w('Hello', 1)], { ch: 0, final: true }))
    dl.handle(results([w('Hi', 1)], { ch: 1, final: true }))
    dl.handle({ type: 'UtteranceEnd', channel: [1, 2], last_word_end: 1.3 })
    expect(out.filter(s => s.final).map(s => s.text)).toEqual(['Hi'])
    dl.flushAll()
    expect(out.filter(s => s.final).map(s => s.text)).toEqual(['Hi', 'Hello'])
  })

  it('ignores messages it doesn’t know', () => {
    const { out, dl } = lines()
    expect(dl.handle({ type: 'Nope' })).toBe(false)
    expect(dl.handle({ type: 'Metadata', request_id: 'x' })).toBe(true)
    expect(out).toEqual([])
  })
})

describe('echo of the meeting in the microphone', () => {
  afterEach(() => vi.useRealTimers())
  const line = (ch: number, text: string, startMs: number): TranscriptSegment => ({
    id: `d-${ch}-${startMs}`,
    speaker: ch === 0 ? 'Jamil' : 'Speaker 1',
    text,
    startMs,
    final: true,
  })

  it('sameWords: most of the shorter line, or the exact words when it is short', () => {
    expect(sameWords('The payments service times out at peak.', 'the payment service times out at peak')).toBe(true)
    expect(sameWords('Yes.', 'yes')).toBe(true)
    expect(sameWords('Yes.', 'Yes, but')).toBe(false)
    expect(sameWords('We should ship on Friday', 'I disagree with all of that')).toBe(false)
  })

  it('drops a microphone line the meeting channel said, in either order', () => {
    vi.useFakeTimers()
    const out: TranscriptSegment[] = []
    const echo = new EchoFilter(s => void out.push(s))
    // the microphone first: held, then dropped when the meeting says it
    echo.push(line(0, 'Let us move the launch to March', 5_000))
    echo.push(line(1, 'Let us move the launch to March.', 4_800))
    // the meeting first: the microphone's copy is dropped right away
    echo.push(line(1, 'Who owns the rollout plan?', 9_000))
    echo.push(line(0, 'who owns the rollout plan', 9_200))
    // the person capturing says something of their own: it goes through after the hold
    echo.push(line(0, 'I can take the rollout plan', 12_000))
    vi.advanceTimersByTime(3_000)
    expect(out.map(s => s.text)).toEqual(['Let us move the launch to March.', 'Who owns the rollout plan?', 'I can take the rollout plan'])
    expect(echo.dropped).toBe(2)
  })

  it('release lets held lines through at once', () => {
    vi.useFakeTimers()
    const out: TranscriptSegment[] = []
    const echo = new EchoFilter(s => void out.push(s))
    echo.push(line(0, 'Last words before stopping', 1_000))
    echo.release()
    expect(out).toHaveLength(1)
  })
})

describe('the device meeting', () => {
  class FakeSocket extends EventEmitter {
    closed?: { code: number; reason: string }
    sent: string[] = []
    close(code: number, reason: string) {
      this.closed = { code, reason }
    }
    send(data: string) {
      this.sent.push(data)
    }
    resume() {}
  }
  const cb = () => ({ onSegment: vi.fn(), onJoined: vi.fn(), onEnded: vi.fn(), onNotice: vi.fn() })
  const opts = (o: Partial<{ name: string; layout: 'split' | 'mic'; takeover: boolean }> = {}) => ({
    name: 'Jamil',
    layout: 'split' as const,
    takeover: false,
    ...o,
  })

  it('the URL asks for two channels in the split layout, one for the microphone only', () => {
    expect(deepgramUrl('split')).toContain('channels=2&multichannel=true')
    expect(deepgramUrl('mic')).toContain('channels=1&multichannel=false')
    expect(deepgramUrl('mic')).toContain('keyterm=Claude')
  })

  it('one device at a time; another can take over; nothing after the end', async () => {
    const c = cb()
    const m = new DeviceMeeting(c, 'room-1')
    await m.start()
    expect(c.onNotice).toHaveBeenLastCalledWith(expect.stringMatching(/Waiting for audio/))
    // stop it reaching Deepgram in the test
    const open = vi.spyOn(m as unknown as { openDeepgram: () => void }, 'openDeepgram').mockImplementation(() => {})

    const a = new FakeSocket()
    m.attach(a as never, opts())
    expect(c.onJoined).toHaveBeenCalledTimes(1)
    expect(c.onNotice).toHaveBeenLastCalledWith(undefined)

    const b = new FakeSocket()
    m.attach(b as never, opts({ name: 'Anna' }))
    expect(b.closed).toEqual({ code: AUDIO_CLOSE.busy, reason: 'Jamil' })

    m.attach(b as never, opts({ name: 'Anna', takeover: true }))
    expect(a.closed).toEqual({ code: AUDIO_CLOSE.takenOver, reason: 'Anna' })
    expect(c.onJoined).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledTimes(2)

    await m.stop()
    expect(b.closed?.code).toBe(AUDIO_CLOSE.ended)
    const late = new FakeSocket()
    m.attach(late as never, opts())
    expect(late.closed?.code).toBe(AUDIO_CLOSE.ended)
  })
})
