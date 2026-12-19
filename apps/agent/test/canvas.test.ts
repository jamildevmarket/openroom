import { atom } from '@tldraw/state'
import { Store } from '@tldraw/store'
import { TLSocketRoom, TLSyncClient } from '@tldraw/sync-core'
import { createShapeId, type TLRecord, type TLShape, type TLShapeId, type TLStoreProps } from '@tldraw/tlschema'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { ClaudeOnCanvas, schema } from '../src/canvas/claude.ts'
import { Loopback } from '../src/canvas/loopback.ts'
import { rooms } from '../src/room/store.ts'
import { seg } from './helpers.ts'

/**
 * Claude and a person on one in-memory tldraw sync room: both are real sync
 * clients (TLSyncClient), so everything here goes through the same protocol a
 * browser uses. The person edits their copy of the document; Claude hears it
 * from the room, like it would from a browser.
 */

const socketRoom = new TLSocketRoom<TLRecord>({ schema })
const room = rooms.create({ title: 'Canvas', source: 'device', meetingUrl: undefined })
// lines minutes apart, so each can open a topic of its own
for (let i = 0; i < 12; i++) rooms.upsertSegment(room.id, seg(`s${i}`, 'Marcus', `Line number ${i}`, i * 200_000))

const claude = new ClaudeOnCanvas(socketRoom)
// what openCanvas does: redraw when the room's board changes
const unsubscribe = rooms.subscribe(room.id, e => {
  if (e.type === 'board') setTimeout(() => claude.render(rooms.require(room.id)), 0)
})
claude.render(room)

const person = new Store<TLRecord, TLStoreProps>({ schema, props: { defaultName: '' } as unknown as TLStoreProps })
const personSocket = new Loopback(socketRoom, 'person')
new TLSyncClient<TLRecord, Store<TLRecord, TLStoreProps>>({
  store: person,
  socket: personSocket,
  presence: atom('person presence', null),
  onLoad: () => {},
  onSyncError: err => {
    throw new Error(`person sync error ${err}`)
  },
})

const shape = (id: string) => person.get(id as TLShapeId) as TLShape | undefined
const cardOf = (topicId: string) => createShapeId(`topic:${topicId}`)
const AGENDA = 'shape:frame:agenda' as TLShapeId
/** Wait until `check` passes (sync and Claude's fade-ins take a few frames). */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 20 })
let topics = 0
/** Claude starts a new agenda topic (each on its own line, minutes after the last). */
const addTopic = async (title: string) => {
  const id = `t${topics}`
  await rooms.applyOp(room.id, 'set_topic', { id, title, gist: `About ${title}`, startSegmentId: `s${topics++}` })
  return id
}

afterAll(() => {
  unsubscribe()
  claude.close()
  personSocket.close()
  socketRoom.close()
})

describe('Claude on the shared canvas', () => {
  it('draws the agenda: a card per topic in the agenda frame, and the person sees it fade in fully', async () => {
    const t = await addTopic('Launch')
    await eventually(() => {
      expect(shape(cardOf(t))?.opacity).toBe(1)
      expect(shape(cardOf(t))?.meta.byClaude).toBe(true)
      expect(shape(cardOf(t))?.parentId).toBe(AGENDA)
    })
  })

  it('a person’s copy of a Claude shape is theirs: it survives Claude’s next render', async () => {
    const t = await addTopic('Copy me')
    await eventually(() => expect(shape(cardOf(t))?.opacity).toBe(1))
    const copy = createShapeId()
    person.put([{ ...shape(cardOf(t))!, id: copy, parentId: 'page:page' as TLShape['parentId'], x: 6000, y: 6000 }])
    // the copy loses Claude's mark
    await eventually(() => expect(shape(copy)?.meta.byClaude).toBeUndefined())
    await addTopic('Something new, so Claude renders again')
    await new Promise(r => setTimeout(r, 400))
    expect(shape(copy)).toBeDefined()
    expect(shape(cardOf(t))).toBeDefined()
  })

  it('a card someone deleted stays deleted; undo brings it back', async () => {
    const t = await addTopic('Delete me')
    await eventually(() => expect(shape(cardOf(t))?.opacity).toBe(1))
    const deleted = shape(cardOf(t))!
    person.remove([deleted.id])
    await addTopic('Another one')
    await new Promise(r => setTimeout(r, 400))
    expect(shape(deleted.id)).toBeUndefined()

    // undo: the browser puts the record back, and Claude keeps it
    person.put([deleted])
    await addTopic('And one more')
    await new Promise(r => setTimeout(r, 400))
    expect(shape(deleted.id)?.meta.byClaude).toBe(true)
  })

  it('a sticky an older board drew for a note is taken off; the note stays', async () => {
    const note = rooms.addNote(room.id, { kind: 'idea', text: 'From an older board', segmentId: 's0', quote: '' })
    const old = createShapeId(`note:${note.id}`)
    const card = shape(cardOf('t0'))!
    person.put([
      {
        ...card,
        id: old,
        type: 'note',
        parentId: 'page:page' as TLShape['parentId'],
        meta: { byClaude: true, noteId: note.id },
        props: {
          color: 'yellow',
          labelColor: 'black',
          size: 's',
          font: 'sans',
          align: 'start',
          verticalAlign: 'start',
          richText: { type: 'doc', content: [] },
          fontSizeAdjustment: 1,
          growY: 0,
          url: '',
          scale: 1,
          textLastEditedBy: null,
        },
      } as TLShape,
    ])
    await eventually(() => expect(shape(old)).toBeDefined())
    // let it reach Claude over the sync socket (on a real old board it's there when Claude joins)
    await new Promise(r => setTimeout(r, 400))
    await addTopic('Render again')
    await eventually(() => expect(shape(old)).toBeUndefined())
    expect(rooms.require(room.id).notes.find(n => n.id === note.id)?.dismissed).toBeUndefined()
  })

  it('a deleted frame comes back when there is something new to put in it', async () => {
    await eventually(() => expect(shape(AGENDA)).toBeDefined())
    const children = person.allRecords().filter((r): r is TLShape => r.typeName === 'shape' && r.parentId === AGENDA)
    // tldraw deletes a frame's children with it
    person.remove([AGENDA, ...children.map(c => c.id)])
    await eventually(() => expect(shape(AGENDA)).toBeUndefined())
    await new Promise(r => setTimeout(r, 300))
    expect(shape(AGENDA)).toBeUndefined()
    const t = await addTopic('After the frame was deleted')
    await eventually(() => {
      expect(shape(AGENDA)).toBeDefined()
      expect(shape(cardOf(t))?.parentId).toBe(AGENDA)
    })
  })

  it('every shape Claude drew has a unique id from the plan', () => {
    const mine = person.allRecords().filter((r): r is TLShape => r.typeName === 'shape' && r.meta.byClaude === true)
    expect(new Set(mine.map(s => s.id)).size).toBe(mine.length)
    expect(mine.every(s => s.id.indexOf(':', 'shape:'.length) !== -1)).toBe(true)
  })
})
