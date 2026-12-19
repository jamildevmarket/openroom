import { describe, expect, it } from 'vitest'
import {
  AskBody,
  CreateRoomBody,
  createSession,
  meetCode,
  NOTE_COLOR,
  normalizeMeetUrl,
  ownerDue,
  readCookie,
  Room,
  SESSION_MAX_AGE_S,
  verifySession,
  visibleSummary,
  MeetingSummary,
  SUMMARY_STUCK_MS,
} from '../src/index.ts'

describe('session cookie', () => {
  const secret = 'a-long-random-secret'
  const now = Date.UTC(2026, 11, 14, 12)

  it('a token signed with the secret verifies', async () => {
    const token = await createSession(secret, now)
    expect(token).toMatch(/^\d+\.[0-9a-f]{64}$/)
    expect(await verifySession(token, secret, now)).toBe(true)
  })

  it('expires after SESSION_MAX_AGE_S, and a token from the future is refused', async () => {
    const token = await createSession(secret, now)
    expect(await verifySession(token, secret, now + (SESSION_MAX_AGE_S - 1) * 1000)).toBe(true)
    expect(await verifySession(token, secret, now + (SESSION_MAX_AGE_S + 1) * 1000)).toBe(false)
    expect(await verifySession(await createSession(secret, now + 3_600_000), secret, now)).toBe(false)
  })

  it('a tampered, re-dated or foreign token is refused', async () => {
    const token = await createSession(secret, now)
    const [issued, sig] = token.split('.')
    const flipped = `${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`
    expect(await verifySession(`${issued}.${flipped}`, secret, now)).toBe(false)
    expect(await verifySession(`${Number(issued) + 1}.${sig}`, secret, now)).toBe(false)
    expect(await verifySession(token, 'another-secret', now)).toBe(false)
    for (const bad of [undefined, null, '', 'x', `${token}.extra`, `abc.${sig}`]) expect(await verifySession(bad, secret, now)).toBe(false)
  })

  it('reads one cookie out of a Cookie header', () => {
    expect(readCookie('a=1; openroom_session=12.ab%3D; b=2', 'openroom_session')).toBe('12.ab=')
    expect(readCookie('a=1', 'openroom_session')).toBeUndefined()
    expect(readCookie(undefined, 'a')).toBeUndefined()
  })
})

describe('Google Meet links', () => {
  it.each([
    ['https://meet.google.com/abc-defg-hij', 'https://meet.google.com/abc-defg-hij'],
    ['meet.google.com/abc-defg-hij', 'https://meet.google.com/abc-defg-hij'],
    ['  http://MEET.google.com/ABC-DEFG-HIJ/?authuser=1  ', 'https://meet.google.com/abc-defg-hij'],
    ['https://meet.google.com/abc-defg-hij#x', 'https://meet.google.com/abc-defg-hij'],
  ])('%s → %s', (input, url) => {
    expect(normalizeMeetUrl(input)).toBe(url)
  })

  it.each(['', 'abc-defg-hij', 'https://evil.com/meet.google.com/abc-defg-hij', 'https://meet.google.com.evil.com/abc-defg-hij', 'https://meet.google.com/abc-defg', 'https://meet.google.com/lookup/abc', 'javascript:alert(1)', 'https://zoom.us/j/123'])(
    'refuses %j',
    input => {
      expect(normalizeMeetUrl(input)).toBeNull()
    },
  )

  it('meetCode gives the code', () => {
    expect(meetCode('meet.google.com/abc-defg-hij')).toBe('abc-defg-hij')
    expect(meetCode('nope')).toBeNull()
  })

  it('the create-room request normalises the link, and needs one for a real call', () => {
    expect(CreateRoomBody.parse({ source: 'recall', meetingUrl: 'meet.google.com/abc-defg-hij' }).meetingUrl).toBe('https://meet.google.com/abc-defg-hij')
    expect(CreateRoomBody.safeParse({ source: 'recall' }).success).toBe(false)
    expect(CreateRoomBody.safeParse({ source: 'recall', meetingUrl: 'zoom.us/j/1' }).success).toBe(false)
    expect(CreateRoomBody.parse({ source: 'device' })).toMatchObject({ source: 'device', title: 'Untitled meeting' })
    // the removed sources can't start a meeting
    expect(CreateRoomBody.safeParse({ source: 'mock' }).success).toBe(false)
    expect(CreateRoomBody.safeParse({ source: 'vexa', meetingUrl: 'meet.google.com/abc-defg-hij' }).success).toBe(false)
  })

  it('asks are bounded', () => {
    expect(AskBody.parse({ text: ' hi ' })).toMatchObject({ text: 'hi', from: 'Board' })
    expect(AskBody.safeParse({ text: 'x'.repeat(2001) }).success).toBe(false)
    expect(AskBody.safeParse({ text: 'x', selection: Array(41).fill('a') }).success).toBe(false)
  })
})

describe('ownerDue', () => {
  it.each([
    ['Marcus', 'Friday', 'Marcus · Friday'],
    ['Marcus', undefined, 'Marcus'],
    [undefined, 'Friday', 'Friday'],
    ['  ', ' ', ''],
    [null, null, ''],
  ])('%j, %j → %j', (owner, due, line) => {
    expect(ownerDue(owner, due)).toBe(line)
  })
})

describe('stickies', () => {
  it('one colour per kind for the agent and the browser', () => {
    expect(Object.keys(NOTE_COLOR).sort()).toEqual(['action', 'decision', 'idea', 'number', 'question'])
    expect(new Set(Object.values(NOTE_COLOR).map(c => c.tldraw)).size).toBe(5)
  })
})

describe('saved rooms', () => {
  it('an old save with removed fields and without newer fields still loads', () => {
    // old saves on disk may still carry removed fields such as helper, teammate, and suggestions
    const old = {
      id: 'r',
      title: 'Old',
      source: 'mock',
      agent: 'live',
      status: 'ended',
      helper: 'idle',
      teammate: 'searching',
      suggestions: [{ id: 's1', kind: 'idea', title: 'T', text: 'x', atMs: 0, createdAt: 1 }],
      participants: [],
      segments: [],
      notes: [],
      board: { topics: [{ title: 'A', gist: '', startMs: 0 }], clusters: [], diagram: { title: '', nodes: [], edges: [] }, comparisons: [], milestones: [] },
      activity: [],
      createdAt: 1,
    }
    const room = Room.parse(old)
    expect(room).toMatchObject({ rev: 0 })
    // an empty old diagram is no diagram; clusters are gone
    expect(room.board.diagrams).toEqual([])
    expect(room.board).not.toHaveProperty('clusters')
    expect(room).not.toHaveProperty('helper')
    expect(room).not.toHaveProperty('teammate')
    expect(room).not.toHaveProperty('suggestions')
  })
})

describe('the summary shown', () => {
  const ready = { status: 'ready' as const, by: 'm', createdAt: 0, summary: 'Old', topics: [], decisions: [], actions: [], openQuestions: [] }

  it('is the ready one; during a rewrite, the one it replaces; a write stuck for 10 minutes is over', () => {
    expect(visibleSummary(undefined)).toEqual({ writing: false })
    expect(visibleSummary(ready)).toEqual({ summary: ready, writing: false })
    expect(visibleSummary({ status: 'writing', startedAt: 0 }, 1000)).toEqual({ summary: undefined, writing: true })
    expect(visibleSummary({ status: 'writing', startedAt: 0, previous: ready }, 1000)).toEqual({ summary: ready, writing: true })
    expect(visibleSummary({ status: 'writing', startedAt: 0, previous: ready }, SUMMARY_STUCK_MS + 1)).toEqual({ summary: ready, writing: false })
  })

  it('a summary saved before topics existed reads with none', () => {
    const { topics: _t, ...old } = ready
    expect(MeetingSummary.parse(old)).toMatchObject({ topics: [] })
  })
})
