import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentStatus, RoomEvent } from '@openroom/shared'
import { createPersist } from '../src/room/persist.ts'
import { RoomStore } from '../src/room/store.ts'
import { seg } from './helpers.ts'

const newRoom = (store = new RoomStore()) => {
  const room = store.create({ title: 'T', source: 'device', meetingUrl: undefined })
  const events: RoomEvent[] = []
  store.subscribe(room.id, e => events.push(e))
  return { store, room, events }
}

describe('upsertSegment', () => {
  it('keeps segments in spoken order, even when they arrive out of order', () => {
    const { store, room } = newRoom()
    store.upsertSegment(room.id, seg('b', 'Anna', 'second', 2000))
    store.upsertSegment(room.id, seg('a', 'Marcus', 'first', 1000))
    store.upsertSegment(room.id, seg('c', 'Anna', 'third', 3000))
    expect(room.segments.map(s => s.id)).toEqual(['a', 'b', 'c'])
  })

  it('a revision replaces the segment, and may move it', () => {
    const { store, room } = newRoom()
    store.upsertSegment(room.id, seg('a', 'Anna', 'one', 1000))
    store.upsertSegment(room.id, seg('live', 'Marcus', 'dr', 500, false))
    store.upsertSegment(room.id, seg('live', 'Marcus', 'draft grows', 1500, false))
    expect(room.segments.map(s => [s.id, s.text])).toEqual([
      ['a', 'one'],
      ['live', 'draft grows'],
    ])
  })

  it('an emptied live draft is removed', () => {
    const { store, room } = newRoom()
    store.upsertSegment(room.id, seg('live', 'Marcus', 'um', 500, false))
    store.upsertSegment(room.id, seg('live', 'Marcus', '', 500, false))
    expect(room.segments).toEqual([])
  })

  it('a new speaker joins the participants, once', () => {
    const { store, room, events } = newRoom()
    store.upsertSegment(room.id, seg('a', 'Anna', 'hi', 0))
    store.upsertSegment(room.id, seg('b', 'Anna', 'again', 1))
    expect(room.participants).toEqual(['Anna'])
    expect(events.filter(e => e.type === 'participants')).toHaveLength(1)
  })
})

describe('status', () => {
  it('moves joining → listening ⇄ thinking / drawing', () => {
    const { store, room, events } = newRoom()
    const path: AgentStatus[] = ['listening', 'thinking', 'drawing', 'listening', 'drawing', 'thinking', 'listening']
    for (const s of path) expect(store.setStatus(room.id, s)).toBe(true)
    expect(events.filter(e => e.type === 'status').map(e => (e.type === 'status' ? e.status : ''))).toEqual(path)
  })

  it('never goes back to joining, and setting the same status is a no-op', () => {
    const { store, room, events } = newRoom()
    store.setStatus(room.id, 'listening')
    expect(store.setStatus(room.id, 'joining')).toBe(false)
    expect(store.setStatus(room.id, 'listening')).toBe(true)
    expect(events.filter(e => e.type === 'status')).toHaveLength(1)
  })

  it('ended is final: nothing moves it again', () => {
    const { store, room, events } = newRoom()
    store.setStatus(room.id, 'ended')
    for (const s of ['joining', 'listening', 'thinking', 'drawing'] as const) expect(store.setStatus(room.id, s)).toBe(false)
    store.doneWorking(room.id)
    expect(room.status).toBe('ended')
    expect(events.filter(e => e.type === 'status')).toHaveLength(1)
  })

  it('doneWorking returns to listening only from thinking or drawing', () => {
    const { store, room } = newRoom()
    store.doneWorking(room.id)
    expect(room.status).toBe('joining')
    // a run can't start drawing before the bot is in
    expect(store.setStatus(room.id, 'drawing')).toBe(false)
    store.setStatus(room.id, 'listening')
    store.setStatus(room.id, 'drawing')
    store.doneWorking(room.id)
    expect(room.status).toBe('listening')
  })
})

describe('applyOp', () => {
  it('logs what changed as Claude’s activity, at the meeting time of the newest line', async () => {
    const { store, room, events } = newRoom()
    store.upsertSegment(room.id, seg('s1', 'Anna', 'Plan the launch', 4000))
    const res = await store.applyOp(room.id, 'set_topic', { id: 'launch', title: 'Launch', gist: 'g', startSegmentId: 's1' })
    expect(res).toEqual({ ok: true, changed: true, text: 'Started the agenda with “Launch”' })
    expect(room.activity).toEqual([expect.objectContaining({ text: res.text, target: 'topic', refs: ['launch'], atMs: 4001 })])
    expect(events.map(e => e.type)).toContain('board')
  })

  it('an op that changes nothing logs nothing', async () => {
    const { store, room } = newRoom()
    const res = await store.applyOp(room.id, 'remove_diagram', { id: 'none' })
    expect(res.changed).toBe(false)
    expect(room.activity).toEqual([])
  })

  it('lays the diagrams out after a diagram op', async () => {
    const { store, room } = newRoom()
    await store.applyOp(room.id, 'set_diagram', { id: 'flow', title: 'Flow' })
    await store.applyOp(room.id, 'upsert_node', { diagramId: 'flow', id: 'a', label: 'A', kind: 'service', segmentIds: [] })
    expect(room.board.diagrams[0].width).toBeGreaterThan(0)
    expect(room.board.diagrams[0].nodes[0].x).toBeDefined()
  })
})

describe('the highlighter revising a note', () => {
  it('rewrites it in place, broadcasts once, and leaves an unchanged note alone', () => {
    const { store, room, events } = newRoom()
    const n = store.addNote(room.id, { kind: 'idea', text: 'Maybe a queue', owner: 'Anna', segmentId: 's1', quote: 'a queue' })
    const changes = { kind: 'decision' as const, text: 'Use a queue for payments', quote: 'a queue' }
    expect(store.reviseNote(room.id, n.id, changes)).toBe(true)
    expect(n).toMatchObject({ id: n.id, kind: 'decision', text: 'Use a queue for payments', segmentId: 's1' })
    expect(n.owner).toBeUndefined() // the revision is the whole note
    expect(n.revisedAt).toBeDefined()
    expect(store.reviseNote(room.id, n.id, changes)).toBe(false)
    expect(events.filter(e => e.type === 'note')).toHaveLength(2)
  })

  it('never touches a note someone rewrote or deleted on an older board', () => {
    const { store, room } = newRoom()
    const edited = store.addNote(room.id, { kind: 'idea', text: 'Queue', segmentId: 's1', quote: '' })
    edited.editedText = 'Our queue'
    const deleted = store.addNote(room.id, { kind: 'idea', text: 'Cache', segmentId: 's1', quote: '' })
    deleted.dismissed = true
    for (const n of [edited, deleted]) expect(store.reviseNote(room.id, n.id, { kind: 'decision', text: 'Other', quote: '' })).toBe(false)
    expect([edited.text, deleted.text]).toEqual(['Queue', 'Cache'])
  })
})

describe('saved meetings', () => {
  it('lists every meeting, but reads a finished one from disk only when it is opened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openroom-store-'))
    const before = new RoomStore()
    const written = createPersist(dir)
    before.load(written)
    const persist = createPersist(dir)
    const { room: ended } = newRoom(before)
    before.upsertSegment(ended.id, seg('s1', 'Anna', 'hello there everyone', 61_000))
    before.addNote(ended.id, { kind: 'decision', text: 'Ship it', segmentId: 's1', quote: '' })
    before.setStatus(ended.id, 'ended')
    const { room: live } = newRoom(before)
    before.setStatus(live.id, 'listening')
    await written.flush()
    expect(readdirSync(join(dir, 'rooms')).sort()).toEqual([`${ended.id}.json`, `${live.id}.json`].sort())

    const after = new RoomStore()
    const stillLive = after.load(persist)
    expect(stillLive.map(r => r.id)).toEqual([live.id])
    const listed = after.list().find(r => r.id === ended.id)
    expect(listed).toMatchObject({ status: 'ended', decisions: 1, durationMs: 61_000, participants: ['Anna'] })
    // opening it reads the whole room
    expect(after.get(ended.id)?.notes.map(n => n.text)).toEqual(['Ship it'])
    expect(after.list().filter(r => r.id === ended.id)).toHaveLength(1)
    after.delete(ended.id)
    expect(after.get(ended.id)).toBeUndefined()
    expect(after.list().map(r => r.id)).toEqual([live.id])
  })

  it('moves a file that doesn’t parse aside instead of dropping it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openroom-store-'))
    const persist = createPersist(dir)
    writeFileSync(join(dir, 'rooms', 'broken.json'), '{ not json')
    const store = new RoomStore()
    expect(store.load(persist)).toEqual([])
    expect(readdirSync(join(dir, 'rooms')).some(f => f.startsWith('broken.json.corrupt-'))).toBe(true)
  })

  it('brings old saves up to date: topic ids, no half-written summary, removed fields stripped', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openroom-store-'))
    const persist = createPersist(dir)
    // old saves on disk may still carry removed fields such as helper, teammate, and suggestions
    const old = {
      id: 'old1',
      title: 'Old',
      source: 'mock',
      agent: 'scripted',
      status: 'listening',
      helper: 'searching',
      teammate: 'searching',
      suggestions: [{ id: 's1', kind: 'idea', title: 'T', text: 'x', atMs: 0, createdAt: 1 }],
      participants: [],
      segments: [],
      notes: [],
      board: {
        topics: [{ title: 'A', gist: '', startMs: 0 }],
        clusters: [{ id: 'c', title: 'Sorted', columns: [] }],
        diagram: { title: 'Old flow', nodes: [{ id: 'a', label: 'A', kind: 'step', segmentIds: [] }], edges: [] },
        comparisons: [],
        milestones: [],
      },
      activity: [],
      summary: { status: 'writing', startedAt: 1 },
      createdAt: 1,
    }
    writeFileSync(join(dir, 'rooms', 'old1.json'), JSON.stringify(old))
    const [room] = new RoomStore().load(persist)
    expect(room.board.topics[0].id).toBe('topic-1')
    expect(room).not.toHaveProperty('teammate')
    expect(room).not.toHaveProperty('suggestions')
    expect(room.summary).toBeUndefined()
    // the one old diagram is read as a list of one; sorted stickies are gone
    expect(room.board.diagrams.map(d => [d.id, d.title, d.nodes.length])).toEqual([['diagram', 'Old flow', 1]])
    expect(room.board).not.toHaveProperty('clusters')
    expect(room.board).not.toHaveProperty('diagram')
  })

  it('a rewrite cut off by a restart brings back the summary it was replacing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openroom-store-'))
    const persist = createPersist(dir)
    const previous = { status: 'ready', by: 'm', createdAt: 1, summary: 'Old', decisions: [], actions: [], openQuestions: [] }
    const saved = {
      id: 'rw1',
      title: 'Rewrite',
      source: 'device',
      status: 'listening',
      participants: [],
      segments: [],
      notes: [],
      board: { topics: [], diagrams: [], comparisons: [], milestones: [] },
      activity: [],
      summary: { status: 'writing', startedAt: 2, previous },
      createdAt: 1,
    }
    writeFileSync(join(dir, 'rooms', 'rw1.json'), JSON.stringify(saved))
    const [room] = new RoomStore().load(persist)
    expect(room.summary).toMatchObject({ status: 'ready', summary: 'Old', topics: [] })
  })
})
