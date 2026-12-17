import { atom } from '@tldraw/state'
import { Store } from '@tldraw/store'
import { TLSocketRoom, TLSyncClient } from '@tldraw/sync-core'
import { createShapeId, type TLRecord, type TLShape, type TLShapeId, type TLStoreProps } from '@tldraw/tlschema'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { noteShapeKey } from '@openroom/shared'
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
rooms.upsertSegment(room.id, seg('s1', 'Marcus', 'We ship on Friday', 0))

const claude = new ClaudeOnCanvas(socketRoom)
// what openCanvas does: redraw when the room's notes or board change
const unsubscribe = rooms.subscribe(room.id, e => {
  if (e.type === 'note' || e.type === 'board') setTimeout(() => claude.render(rooms.require(room.id)), 0)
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
const stickyOf = (noteId: string) => createShapeId(noteShapeKey(noteId))
const NOTES_FRAME = 'shape:frame:notes' as TLShapeId
/** Wait until `check` passes (sync and Claude's fade-ins take a few frames). */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: 3000, interval: 20 })
const addNote = (text: string) => rooms.addNote(room.id, { kind: 'idea', text, segmentId: 's1', quote: '' })

afterAll(() => {
  unsubscribe()
  claude.close()
  personSocket.close()
  socketRoom.close()
})

describe('Claude on the shared canvas', () => {
  it('draws a sticky per note, in the notes frame, and the person sees it fade in fully', async () => {
    const n = addNote('Ship on Friday')
    await eventually(() => {
      expect(shape(stickyOf(n.id))?.opacity).toBe(1)
      expect(shape(stickyOf(n.id))?.meta.byClaude).toBe(true)
      expect(shape(NOTES_FRAME)).toBeDefined()
    })
  })

  it('a person’s copy of a Claude sticky is theirs: it survives Claude’s next render', async () => {
    const n = addNote('Copy me')
    await eventually(() => expect(shape(stickyOf(n.id))?.opacity).toBe(1))
    const copy = createShapeId()
    person.put([{ ...shape(stickyOf(n.id))!, id: copy, parentId: 'page:page' as TLShape['parentId'], x: 3000, y: 3000 }])
    // the copy loses Claude's mark
    await eventually(() => expect(shape(copy)?.meta.byClaude).toBeUndefined())
    addNote('Something new, so Claude renders again')
    await new Promise(r => setTimeout(r, 400))
    expect(shape(copy)).toBeDefined()
    expect(shape(stickyOf(n.id))).toBeDefined()
  })

  it('deleting a Claude sticky dismisses its note, and Claude doesn’t draw it again; undo brings both back', async () => {
    const n = addNote('Delete me')
    await eventually(() => expect(shape(stickyOf(n.id))?.opacity).toBe(1))
    const deleted = shape(stickyOf(n.id))!
    person.remove([deleted.id])
    await eventually(() => expect(rooms.require(room.id).notes.find(x => x.id === n.id)?.dismissed).toBe(true))
    addNote('Another one')
    await new Promise(r => setTimeout(r, 400))
    expect(shape(deleted.id)).toBeUndefined()

    // undo: the browser puts the record back
    person.put([deleted])
    await eventually(() => expect(rooms.require(room.id).notes.find(x => x.id === n.id)?.dismissed).toBeUndefined())
    expect(shape(deleted.id)?.meta.byClaude).toBe(true)
  })

  it('rewriting a sticky changes the note’s text (without Claude’s header), and Claude keeps their words', async () => {
    const n = rooms.addNote(room.id, { kind: 'decision', text: 'Ship Friday', segmentId: 's1', quote: '' })
    await eventually(() => expect(shape(stickyOf(n.id))?.opacity).toBe(1))
    const sticky = shape(stickyOf(n.id))!
    if (sticky.type !== 'note') throw new Error('not a sticky')
    const p = (text: string, bold = false) => ({ type: 'paragraph', content: [{ type: 'text', text, ...(bold ? { marks: [{ type: 'bold' }] } : {}) }] })
    person.put([{ ...sticky, props: { ...sticky.props, richText: { type: 'doc', content: [p('Decided', true), p('Ship on Monday instead')] } } }])
    await eventually(() => expect(rooms.require(room.id).notes.find(x => x.id === n.id)?.editedText).toBe('Ship on Monday instead'))
    addNote('Render again')
    await new Promise(r => setTimeout(r, 300))
    expect(JSON.stringify(shape(sticky.id)?.props)).toContain('Ship on Monday instead')
  })

  it('a deleted frame comes back when there is something new to put in it', async () => {
    await eventually(() => expect(shape(NOTES_FRAME)).toBeDefined())
    const children = person.allRecords().filter((r): r is TLShape => r.typeName === 'shape' && r.parentId === NOTES_FRAME)
    // tldraw deletes a frame's children with it
    person.remove([NOTES_FRAME, ...children.map(c => c.id)])
    await eventually(() => expect(shape(NOTES_FRAME)).toBeUndefined())
    await new Promise(r => setTimeout(r, 300))
    expect(shape(NOTES_FRAME)).toBeUndefined()
    const n = addNote('After the frame was deleted')
    await eventually(() => {
      expect(shape(NOTES_FRAME)).toBeDefined()
      expect(shape(stickyOf(n.id))?.parentId).toBe(NOTES_FRAME)
    })
  })

  it('every shape Claude drew has a unique id from the plan', () => {
    const mine = person.allRecords().filter((r): r is TLShape => r.typeName === 'shape' && r.meta.byClaude === true)
    expect(new Set(mine.map(s => s.id)).size).toBe(mine.length)
    expect(mine.every(s => s.id.indexOf(':', 'shape:'.length) !== -1)).toBe(true)
  })
})
