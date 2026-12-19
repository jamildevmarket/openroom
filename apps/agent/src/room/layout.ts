import { DIAGRAM_NODE, type Diagram, type DiagramEdge, type DiagramNode } from '@openroom/shared'

/**
 * Models are bad at coordinates, so Claude only says *what* is in a diagram
 * and how it connects. This decides *where* it goes, the way you'd draw it on
 * a whiteboard: steps flow left to right in ranks (the board mirrors it for
 * right-to-left languages), and the boxes inside a rank are ordered by where
 * their parents are, so arrows cross as little as possible. Nodes keep their
 * ids, so the board animates them to their new spots when something is added
 * in the middle.
 *
 * A diagram holds at most 8 boxes (DIAGRAM_LIMITS), so one row of ranks is
 * always enough: no wrapping, and no arrow ever jumps back across the drawing.
 */

const NODE_W = DIAGRAM_NODE.w
const NODE_H = DIAGRAM_NODE.h
const GAP_X = 128 // between ranks, room for an arrow label
const GAP_Y = 40 // between nodes stacked in one rank
const PAD = 12

export function layoutDiagram(diagram: Diagram): Diagram {
  const nodes = diagram.nodes
  if (nodes.length === 0) return { ...diagram, edges: [], width: 0, height: 0 }

  const ids = new Set(nodes.map(node => node.id))
  // only arrows between two different nodes that exist (the board ops reject the rest; this keeps old saves tidy)
  const edges = diagram.edges
    .filter(edge => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to)
    .map(({ id, from, to, label }): DiagramEdge => ({ id, from, to, ...(label !== undefined ? { label } : {}) }))
  const rank = rankNodes(nodes, edges)
  const rankCount = Math.max(...rank.values()) + 1

  const byRank: DiagramNode[][] = Array.from({ length: rankCount }, () => [])
  for (const node of nodes) byRank[rank.get(node.id)!].push(node)
  orderRanks(byRank, edges)

  const tallest = Math.max(...byRank.map(stack => stack.length))
  const height = PAD * 2 + tallest * NODE_H + (tallest - 1) * GAP_Y
  const pos = new Map<string, { x: number; y: number }>()
  byRank.forEach((stack, k) => {
    const stackH = stack.length * NODE_H + (stack.length - 1) * GAP_Y
    const top = PAD + (height - PAD * 2 - stackH) / 2
    stack.forEach((node, i) => {
      pos.set(node.id, { x: PAD + k * (NODE_W + GAP_X), y: top + i * (NODE_H + GAP_Y) })
    })
  })

  return {
    ...diagram,
    nodes: nodes.map(node => ({ ...node, ...pos.get(node.id) })),
    edges,
    width: PAD * 2 + rankCount * NODE_W + (rankCount - 1) * GAP_X,
    height,
  }
}

/**
 * The barycenter heuristic: rank by rank, sort the boxes by the average
 * position of the boxes they're connected to in the rank before (then a pass
 * back using the rank after), so arrows mostly run straight instead of
 * crossing. Ties keep the model's order, so a stable diagram stays put.
 */
function orderRanks(byRank: DiagramNode[][], edges: DiagramEdge[]) {
  const sortBy = (stack: DiagramNode[], neighbours: (id: string) => string[], ref: DiagramNode[]) => {
    const at = new Map(ref.map((node, i) => [node.id, i]))
    const weight = new Map(
      stack.map((node, i) => {
        const near = neighbours(node.id)
          .map(id => at.get(id))
          .filter((i): i is number => i !== undefined)
        return [node.id, near.length ? near.reduce((a, b) => a + b, 0) / near.length : i]
      }),
    )
    const order = new Map(stack.map((node, i) => [node.id, i]))
    stack.sort((a, b) => weight.get(a.id)! - weight.get(b.id)! || order.get(a.id)! - order.get(b.id)!)
  }
  const parents = (id: string) => edges.filter(e => e.to === id).map(e => e.from)
  const children = (id: string) => edges.filter(e => e.from === id).map(e => e.to)
  for (let k = 1; k < byRank.length; k++) sortBy(byRank[k], parents, byRank[k - 1])
  for (let k = byRank.length - 2; k >= 0; k--) sortBy(byRank[k], children, byRank[k + 1])
}

/** Longest path from the sources, ignoring edges that close a cycle. */
function rankNodes(nodes: DiagramNode[], edges: DiagramEdge[]) {
  const out = new Map<string, string[]>(nodes.map(node => [node.id, []]))
  const indeg = new Map<string, number>(nodes.map(node => [node.id, 0]))
  const state = new Map<string, 'open' | 'done'>()
  const keep: DiagramEdge[] = []

  // drop back edges (DFS in model order) so ranking terminates
  const adj = new Map<string, DiagramEdge[]>(nodes.map(node => [node.id, []]))
  for (const edge of edges) adj.get(edge.from)!.push(edge)
  const visit = (id: string) => {
    state.set(id, 'open')
    for (const edge of adj.get(id)!) {
      if (state.get(edge.to) === 'open') continue // back edge
      keep.push(edge)
      if (!state.has(edge.to)) visit(edge.to)
    }
    state.set(id, 'done')
  }
  for (const node of nodes) if (!state.has(node.id)) visit(node.id)

  for (const edge of keep) {
    out.get(edge.from)!.push(edge.to)
    indeg.set(edge.to, indeg.get(edge.to)! + 1)
  }
  const rank = new Map<string, number>(nodes.map(node => [node.id, 0]))
  const queue = nodes.filter(node => indeg.get(node.id) === 0).map(node => node.id)
  while (queue.length) {
    const id = queue.shift()!
    for (const to of out.get(id)!) {
      rank.set(to, Math.max(rank.get(to)!, rank.get(id)! + 1))
      indeg.set(to, indeg.get(to)! - 1)
      if (indeg.get(to) === 0) queue.push(to)
    }
  }
  return rank
}
