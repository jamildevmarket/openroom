import { describe, expect, it } from 'vitest'
import { DIAGRAM_NODE, type Diagram } from '@openroom/shared'
import { layoutDiagram } from '../src/room/layout.ts'

const diagram = (ids: string[], edges: [string, string][]): Diagram => ({
  id: 'd',
  title: '',
  nodes: ids.map(id => ({ id, label: id, kind: 'step', segmentIds: [] })),
  edges: edges.map(([from, to]) => ({ id: `${from}->${to}`, from, to })),
  width: 0,
  height: 0,
})
const pos = (d: Diagram) => Object.fromEntries(d.nodes.map(n => [n.id, { x: n.x!, y: n.y! }]))

describe('layoutDiagram', () => {
  it('an empty diagram has no size', () => {
    expect(layoutDiagram(diagram([], []))).toMatchObject({ width: 0, height: 0, edges: [] })
  })

  it('a flow goes left to right, one rank per step', () => {
    const p = pos(layoutDiagram(diagram(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']])))
    expect(p.a.x).toBeLessThan(p.b.x)
    expect(p.b.x).toBeLessThan(p.c.x)
    expect(p.a.y).toBe(p.b.y)
  })

  it('branches stack in one rank, without overlapping', () => {
    const d = layoutDiagram(diagram(['a', 'b', 'c'], [['a', 'b'], ['a', 'c']]))
    const p = pos(d)
    expect(p.b.x).toBe(p.c.x)
    expect(Math.abs(p.b.y - p.c.y)).toBeGreaterThanOrEqual(DIAGRAM_NODE.h)
  })

  it('a flow of up to 8 boxes stays on one row, and the frame fits every node', () => {
    const ids = ['1', '2', '3', '4', '5', '6', '7']
    const d = layoutDiagram(diagram(ids, ids.slice(1).map((id, i) => [ids[i], id] as [string, string])))
    const p = pos(d)
    expect(new Set(Object.values(p).map(v => v.y)).size).toBe(1)
    for (const { x, y } of Object.values(p)) {
      expect(x + DIAGRAM_NODE.w).toBeLessThanOrEqual(d.width)
      expect(y + DIAGRAM_NODE.h).toBeLessThanOrEqual(d.height)
    }
  })

  it('orders each rank by where its parents are, so arrows don’t cross', () => {
    // a → x, b → y, but the model listed y before x: x goes next to a, y next to b
    const d = layoutDiagram(diagram(['a', 'b', 'y', 'x'], [['a', 'x'], ['b', 'y']]))
    const p = pos(d)
    expect(p.a.y).toBeLessThan(p.b.y)
    expect(p.x.y).toBeLessThan(p.y.y)
  })

  it('survives a cycle, and drops self-edges and arrows to missing nodes', () => {
    const d = layoutDiagram(diagram(['a', 'b'], [['a', 'b'], ['b', 'a'], ['a', 'a'], ['a', 'ghost']]))
    expect(d.edges.map(e => e.id)).toEqual(['a->b', 'b->a'])
    expect(d.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true)
  })

  it('keeps node ids and order, so the board can animate them to their new places', () => {
    const d = layoutDiagram(diagram(['z', 'y', 'x'], [['x', 'y']]))
    expect(d.nodes.map(n => n.id)).toEqual(['z', 'y', 'x'])
  })
})
