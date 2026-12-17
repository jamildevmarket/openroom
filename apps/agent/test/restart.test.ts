import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CreateRoomBody, emptyBoard, type Room } from '@openroom/shared'
import { fakeMastra, seg } from './helpers.ts'

// a server set up for real calls with Recall (no request ever leaves: fetch is faked)
vi.hoisted(() => {
  process.env.RECALL_API_KEY = 'test-recall-key'
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key'
})
vi.mock('../src/canvas/server.ts', () => ({ openCanvas: vi.fn(), closeCanvas: vi.fn(), retireClaude: vi.fn() }))

const { closeCanvas, openCanvas } = await import('../src/canvas/server.ts')
const { getController, liveControllers, openRoom, reattachRoom } = await import('../src/room/controller.ts')
const { createPersist } = await import('../src/room/persist.ts')
const { rooms } = await import('../src/room/store.ts')
const { RecallMeeting } = await import('../src/meeting/recall.ts')

/** A fake Recall API: `bots` says what GET /bot/<id>/ answers; POST /bot/ fails unless `create` is set. */
function fakeRecall(bots: Record<string, string>, create?: string) {
  const requests: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      requests.push(`${init?.method ?? 'GET'} ${path}`)
      if (path === '/api/v1/bot/' && init?.method === 'POST') {
        return create ? Response.json({ id: create, status_changes: [] }) : new Response('nope', { status: 500 })
      }
      const id = path.match(/^\/api\/v1\/bot\/([^/]+)\/$/)?.[1]
      if (id && bots[id]) return Response.json({ id, status_changes: [{ code: bots[id] }] })
      return Response.json({})
    }),
  )
  return requests
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('starting a meeting', () => {
  it('a bot that can’t join leaves nothing behind: no room, no controller, no canvas', async () => {
    const requests = fakeRecall({})
    const before = rooms.list().length
    const { mastra } = fakeMastra()
    await expect(
      openRoom(mastra, CreateRoomBody.parse({ source: 'recall', meetingUrl: 'https://meet.google.com/abc-defg-hij', title: 'Standup' })),
    ).rejects.toThrow(/Recall refused the bot/)
    expect(requests).toEqual(['POST /api/v1/bot/'])
    expect(rooms.list()).toHaveLength(before)
    expect(liveControllers()).toHaveLength(0)
    expect(openCanvas).toHaveBeenCalledTimes(1)
    expect(closeCanvas).toHaveBeenCalledWith(vi.mocked(openCanvas).mock.calls[0][0])
  })

  it('a bot that joins saves its id, so a restart can find it', async () => {
    vi.useFakeTimers()
    fakeRecall({ 'bot-9': 'joining_call' }, 'bot-9')
    const room = await openRoom(fakeMastra().mastra, CreateRoomBody.parse({ source: 'recall', meetingUrl: 'meet.google.com/abc-defg-hij' }))
    expect(rooms.get(room.id)).toMatchObject({ botId: 'bot-9', meetingUrl: 'https://meet.google.com/abc-defg-hij', status: 'joining' })
    await getController(room.id)?.end()
    expect(rooms.get(room.id)?.status).toBe('ended')
  })
})

describe('after a restart', () => {
  const saved = (over: Partial<Room>): Room => ({
    id: 'x',
    title: 'Saved',
    source: 'recall',
    status: 'listening',
    rev: 3,
    participants: ['Anna'],
    segments: [seg('s1', 'Anna', 'We go with the queue', 1000)],
    notes: [],
    board: emptyBoard(),
    activity: [],
    suggestions: [],
    teammate: 'searching',
    createdAt: 1,
    ...over,
  })

  it('a live meeting follows its bot again; one that can’t be followed ends with a notice', async () => {
    vi.useFakeTimers()
    const dir = mkdtempSync(join(tmpdir(), 'openroom-restart-'))
    const persist = createPersist(dir)
    const write = (room: Room) => writeFileSync(join(dir, 'rooms', `${room.id}.json`), JSON.stringify(room))
    write(saved({ id: 'alive', status: 'thinking', meetingUrl: 'https://meet.google.com/abc-defg-hij', botId: 'bot-1' }))
    write(saved({ id: 'left', meetingUrl: 'https://meet.google.com/abc-defg-hij', botId: 'bot-2' }))
    write(saved({ id: 'nobot', meetingUrl: 'https://meet.google.com/abc-defg-hij' }))
    // meetings from the sources openroom no longer has: a demo replay, a Vexa bot
    write(saved({ id: 'replay', source: 'mock' }))
    write(saved({ id: 'vexa', source: 'vexa', meetingUrl: 'https://meet.google.com/abc-defg-hij', botId: 'v-1' }))
    write(saved({ id: 'done', status: 'ended' }))
    const requests = fakeRecall({ 'bot-1': 'in_call_recording', 'bot-2': 'done' })

    const live = rooms.load(persist)
    expect(live.map(r => r.id).sort()).toEqual(['alive', 'left', 'nobot', 'replay', 'vexa'])
    const { mastra } = fakeMastra()
    for (const room of live) await reattachRoom(mastra, room)

    // picked up: same bot, back to listening, nobody busy
    expect(getController('alive')).toBeDefined()
    expect(rooms.get('alive')).toMatchObject({ status: 'listening', teammate: 'idle' })
    expect(rooms.get('alive')?.notice).toBeUndefined()
    expect(openCanvas).toHaveBeenCalledWith('alive')
    expect(requests).toContain('GET /api/v1/bot/bot-1/')
    // not picked up: ended, and the header says why
    for (const id of ['left', 'nobot', 'replay', 'vexa']) {
      expect(getController(id)).toBeUndefined()
      expect(rooms.get(id)).toMatchObject({ status: 'ended', notice: 'Stopped when the server restarted' })
    }
    // a finished meeting stays as it was
    expect(rooms.get('done')?.status).toBe('ended')
    expect(rooms.get('done')?.notice).toBeUndefined()

    // the followed bot's transcript lines reach the room again
    const meeting = getController('alive')?.meeting
    expect(meeting).toBeInstanceOf(RecallMeeting)
    ;(meeting as InstanceType<typeof RecallMeeting>).handleEvent({
      event: 'transcript.data',
      data: { data: { words: [{ text: 'Back again', start_timestamp: { relative: 5 } }], participant: { id: 1, name: 'Anna' } }, bot: { id: 'bot-1' } },
    })
    expect(rooms.get('alive')?.segments.map(s => s.text)).toEqual(['We go with the queue', 'Back again'])

    await getController('alive')?.end()
    expect(requests).toContain('POST /api/v1/bot/bot-1/leave_call/')
    await persist.flush()
  })
})
