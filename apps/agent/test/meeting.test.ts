import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TranscriptSegment } from '@openroom/shared'

// the bots read their settings at import
vi.hoisted(() => {
  process.env.RECALL_API_KEY = 'test-recall-key'
})

const { RecallMeeting, recallToken, recallTokenOk } = await import('../src/meeting/recall.ts')

function callbacks() {
  const segments: TranscriptSegment[] = []
  const notices: (string | undefined)[] = []
  const cb = {
    onSegment: (s: TranscriptSegment) => void segments.push(s),
    onJoined: vi.fn(),
    onEnded: vi.fn(),
    onNotice: (n: string | undefined) => void notices.push(n),
  }
  return { cb, segments, notices }
}

const word = (text: string, at: number) => ({ text, start_timestamp: { relative: at } })
const recallEvent = (event: 'transcript.data' | 'transcript.partial_data', words: ReturnType<typeof word>[], who = { id: 7, name: 'Anna' }, bot = 'bot-1') => ({
  event,
  data: { data: { words, participant: who }, bot: { id: bot } },
})

describe('Recall events', () => {
  afterEach(() => vi.unstubAllGlobals())

  const meeting = () => {
    const c = callbacks()
    return { ...c, m: new RecallMeeting(c.cb, 'meet.google.com/abc-defg-hij', 'room-1', 'bot-1') }
  }

  it('a partial line is one live line per speaker; a final one replaces it', () => {
    const { m, segments, cb } = meeting()
    expect(m.handleEvent(recallEvent('transcript.partial_data', [word('We', 1.2), word('ship', 1.5)]))).toBe(true)
    expect(segments.at(-1)).toEqual({ id: 'live:7', speaker: 'Anna', text: 'We ship', startMs: 1200, final: false })
    expect(cb.onJoined).toHaveBeenCalledTimes(1)
    m.handleEvent(recallEvent('transcript.data', [word('We', 1.2), word('ship', 1.5), word('Friday', 1.8), word('.', 2)]))
    const [cleared, line] = segments.slice(-2)
    expect(cleared).toMatchObject({ id: 'live:7', text: '', final: false })
    expect(line).toMatchObject({ speaker: 'Anna', text: 'We ship Friday.', startMs: 1200, final: true })
    expect(line.id).toMatch(/^r-7-1200-[0-9a-f]{8}$/)
  })

  it('a final line delivered twice is used once; a revised one gets its own id', () => {
    const { m, segments } = meeting()
    const final = recallEvent('transcript.data', [word('Hello', 3)])
    expect(m.handleEvent(final)).toBe(true)
    expect(m.handleEvent(final)).toBe(false)
    expect(segments.filter(s => s.final)).toHaveLength(1)
    m.handleEvent(recallEvent('transcript.data', [word('Hello,', 3), word('all', 3.4)]))
    const finals = segments.filter(s => s.final)
    expect(finals).toHaveLength(2)
    expect(finals[0].id).not.toBe(finals[1].id)
  })

  it('ignores another bot, payloads it doesn’t know, empty lines, and anything after it stopped', async () => {
    const { m, segments } = meeting()
    expect(m.handleEvent(recallEvent('transcript.data', [word('x', 1)], undefined, 'other-bot'))).toBe(false)
    expect(m.handleEvent({ event: 'bot.status_change', data: {} })).toBe(false)
    expect(m.handleEvent(recallEvent('transcript.data', []))).toBe(false)
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}')))
    await m.stop()
    expect(m.handleEvent(recallEvent('transcript.data', [word('late', 9)]))).toBe(false)
    expect(segments).toEqual([])
  })

  it('a speaker without a name is "Someone"', () => {
    const { m, segments } = meeting()
    m.handleEvent(recallEvent('transcript.data', [word('Hi', 0)], { id: 3, name: '' }))
    expect(segments.at(-1)?.speaker).toBe('Someone')
  })

  it('the webhook token is per room and checked exactly', () => {
    expect(recallTokenOk('room-1', recallToken('room-1'))).toBe(true)
    expect(recallTokenOk('room-2', recallToken('room-1'))).toBe(false)
    expect(recallTokenOk('room-1', undefined)).toBe(false)
    expect(recallTokenOk('room-1', `${recallToken('room-1')}x`)).toBe(false)
  })

  it('refuses a link that isn’t Google Meet', () => {
    expect(() => new RecallMeeting(callbacks().cb, 'https://zoom.us/j/123', 'r')).toThrow(/Not a Google Meet link/)
  })
})
