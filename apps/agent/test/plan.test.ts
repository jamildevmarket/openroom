import { describe, expect, it } from 'vitest'
import type { Diagram, Room } from '@openroom/shared'
import { edgeLabel, isRtl, type ItemPlan, plan, ROW_W, shapeIdFor } from '../src/canvas/plan.ts'
import { specFor } from '../src/canvas/shapes.ts'
import { layoutDiagram } from '../src/room/layout.ts'
import { makeRoom, note } from './helpers.ts'

type Geo = Extract<ItemPlan, { kind: 'geo' }>
type Arrow = Extract<ItemPlan, { kind: 'arrow' }>
const geo = (items: ItemPlan[], id: string) => items.find((i): i is Geo => i.kind === 'geo' && i.id === id)
const arrows = (items: ItemPlan[]) => items.filter((i): i is Arrow => i.kind === 'arrow')

const diagram = (id: string, topicId: string | undefined, labels: string[], edgeLabels: (string | undefined)[] = []): Diagram =>
  layoutDiagram({
    id,
    ...(topicId ? { topicId } : {}),
    title: `${id} diagram`,
    nodes: labels.map((label, i) => ({ id: `n${i}`, label, kind: 'service', segmentIds: i ? [] : ['s3'] })),
    edges: labels.slice(1).map((_, i) => ({ id: `n${i}->n${i + 1}`, from: `n${i}`, to: `n${i + 1}`, label: edgeLabels[i] })),
    width: 0,
    height: 0,
  })

/** A room with two topics, notes, two diagrams, a comparison and a timeline. */
function fullRoom(): Room {
  const room = makeRoom({
    notes: [
      note('n1', 'number', 'checkouts fail', 's1', { value: '8%' }),
      note('n2', 'idea', 'Retry in the app', 's2'),
      note('n3', 'decision', 'Go with the queue', 's3'),
    ],
  })
  room.board.topics = [
    { id: 'launch', title: 'Launch', gist: 'Planning the launch', startMs: 0, segmentId: 's1' },
    { id: 'queue', title: 'Queue', gist: 'A queue in front of payments', startMs: 10_000, segmentId: 's3' },
  ]
  room.board.currentTopicId = 'queue'
  // listed out of topic order: the board puts them in topic order
  room.board.diagrams = [diagram('payments', 'queue', ['App', 'Queue'], ['enqueue']), diagram('release', 'launch', ['Build', 'Ship'], ['then'])]
  room.board.comparisons = [
    {
      id: 'q-vs-r',
      title: 'Queue or retries',
      options: [{ label: 'Queue', chosen: true }, { label: 'Retries', chosen: false }],
      rows: [{ criterion: 'Time', cells: ['week', 'days'] }],
      segmentIds: ['s3'],
    },
  ]
  room.board.milestones = [
    { id: 'sync', date: 'Thursday', order: 20261126, text: 'Next sync', segmentId: 's3' },
    { id: 'review', date: 'Dec 8', order: 20261208, text: 'Review' },
  ]
  return room
}

describe('plan', () => {
  it('gives every frame and shape a unique, stable id', () => {
    const room = fullRoom()
    const a = plan(room)
    const ids = [...a.frames.map(f => f.id), ...a.items.map(i => i.id)]
    expect(new Set(ids).size).toBe(ids.length)
    // the same room plans the same ids (an update edits shapes instead of drawing new ones)
    const b = plan(room)
    expect([...b.frames.map(f => f.id), ...b.items.map(i => i.id)]).toEqual(ids)
  })

  it('the agenda on top, then a frame per diagram in topic order, then comparisons and the timeline', () => {
    const { frames } = plan(fullRoom())
    expect(frames.map(f => f.key)).toEqual(['agenda', 'diagram:release', 'diagram:payments', 'cmp:q-vs-r', 'timeline'])
    const agenda = frames[0]
    for (const frame of frames.slice(1)) expect(frame.y).toBeGreaterThan(agenda.y + agenda.h)
  })

  it('notes are never drawn on the board', () => {
    const { items } = plan(fullRoom())
    expect(items.some(i => i.id.startsWith('shape:note:'))).toBe(false)
    expect(items.every(i => i.kind === 'geo' || i.kind === 'arrow' || i.kind === 'label')).toBe(true)
  })

  it('a numbered card per topic with its gist; the current one in violet until the meeting ends', () => {
    const room = fullRoom()
    const items = plan(room).items
    const launch = geo(items, shapeIdFor.topic('launch'))!
    const queue = geo(items, shapeIdFor.topic('queue'))!
    expect(launch.text.lines.map(l => l.text)).toEqual(['1. Launch', 'Planning the launch'])
    expect(queue.text.lines[0].text).toBe('2. Queue')
    expect([launch.color, queue.color]).toEqual(['black', 'violet'])
    expect(launch.segmentIds).toEqual(['s1'])
    room.status = 'ended'
    expect(geo(plan(room).items, shapeIdFor.topic('queue'))!.color).toBe('black')
  })

  it('a diagram’s boxes are named per diagram, and empty diagrams get no frame', () => {
    const room = fullRoom()
    room.board.diagrams.push({ id: 'empty', title: 'Nothing yet', nodes: [], edges: [], width: 0, height: 0 })
    const { frames, items } = plan(room)
    expect(frames.some(f => f.key === 'diagram:empty')).toBe(false)
    const app = geo(items, shapeIdFor.node('payments', 'n0'))!
    expect(app.parent).toBe('shape:frame:diagram:payments')
    expect(app.segmentIds).toEqual(['s3'])
  })

  it('draws an arrow label only when it says something', () => {
    const items = plan(fullRoom()).items
    const labels = Object.fromEntries(arrows(items).filter(a => a.id.includes('edge:')).map(a => [a.id, a.label]))
    expect(labels['shape:edge:payments:n0->n1']).toBe('enqueue')
    expect(labels['shape:edge:release:n0->n1']).toBeUndefined()
    expect([edgeLabel('ثم'), edgeLabel(' Then '), edgeLabel('→'), edgeLabel('calls')]).toEqual([undefined, undefined, undefined, 'calls'])
  })

  it('Arabic diagrams flow right to left', () => {
    const room = fullRoom()
    room.board.diagrams = [diagram('ar', undefined, ['العميل', 'الخادم', 'قاعدة البيانات'])]
    const items = plan(room).items
    const x = (i: number) => geo(items, shapeIdFor.node('ar', `n${i}`))!.x
    expect(x(0)).toBeGreaterThan(x(1))
    expect(x(1)).toBeGreaterThan(x(2))
    expect(isRtl(['Payments queue'])).toBe(false)
    expect(isRtl(['قائمة المدفوعات via Stripe'])).toBe(true)
  })

  it('agenda cards are plain geo shapes Claude owns the text of', () => {
    const item = geo(plan(fullRoom()).items, shapeIdFor.topic('launch'))!
    const spec = specFor(item)
    expect(spec.type).toBe('geo')
    expect(spec.owns).toContain('richText')
  })

  it('a milestone without a segment points nowhere instead of at a made-up line', () => {
    const items = plan(fullRoom()).items
    const review = items.find(i => i.id === shapeIdFor.milestone('review'))
    expect(review?.kind === 'geo' && review.segmentIds).toEqual([])
  })

  it('draws one cell per option even for a row saved with too many cells', () => {
    const room = fullRoom()
    room.board.comparisons[0].rows[0].cells = ['a', 'b', 'c']
    const cells = plan(room).items.filter(i => i.id.startsWith('shape:cmp:q-vs-r:0:'))
    expect(cells).toHaveLength(2)
  })

  it('frames come in rows at most ROW_W wide', () => {
    const room = fullRoom()
    for (let i = 0; i < 6; i++) room.board.diagrams.push(diagram(`extra-${i}`, undefined, ['A', 'B', 'C', 'D']))
    const { frames } = plan(room)
    const rows = new Map<number, typeof frames>()
    for (const f of frames) rows.set(f.y, [...(rows.get(f.y) ?? []), f])
    expect(rows.size).toBeGreaterThan(2)
    for (const row of rows.values()) expect(Math.max(...row.map(f => f.x + f.w))).toBeLessThanOrEqual(ROW_W)
  })

  it('frames never overlap, and flow around people’s shapes and frames someone moved', () => {
    const room = fullRoom()
    const obstacle = { x: 0, y: 0, w: 400, h: 300 }
    const pinned = new Map([['shape:frame:diagram:payments' as never, { x: 5000, y: 5000, w: 1, h: 1 }]])
    const { frames } = plan(room, { obstacles: [obstacle], pinned })
    const boxes = [...frames.map(f => ({ x: f.x, y: f.y, w: f.w, h: f.h })), obstacle]
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const [a, b] = [boxes[i], boxes[j]]
        const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
        expect(overlap, `${i} and ${j} overlap`).toBe(false)
      }
    }
    expect(frames.find(f => f.key === 'diagram:payments')).toMatchObject({ x: 5000, y: 5000 })
  })
})
