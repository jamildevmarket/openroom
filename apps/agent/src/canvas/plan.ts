import { createShapeId, type TLShapeId } from '@tldraw/tlschema'
import { DIAGRAM_NODE, type ActivityTarget, type Comparison, type Diagram, type DiagramNode, type Room, type Topic } from '@openroom/shared'

/**
 * Room → what should be on the whiteboard. Pure: no editor, no canvas, so it's
 * easy to reason about (and to test). claude.ts compares the plan with the
 * canvas and writes only the difference.
 *
 * Someone who missed the meeting should be able to follow it from the board,
 * so it holds the structure, not every note (notes live in the Notes view):
 *
 *   ┌ Agenda: one numbered card per topic, with its gist ──────────────────┐
 *   └──────────────────────────────────────────────────────────────────────┘
 *   ┌ <diagram> ──┐  ┌ <diagram> ──┐  ┌ <comparison> ──┐  ┌ Timeline ──┐
 *   └─────────────┘  └─────────────┘  └────────────────┘  └────────────┘
 *
 * Diagrams come in topic order, then comparisons and the timeline, in rows at
 * most ROW_W wide, flowing around anything people placed. Every shape has a
 * stable id derived from what it shows, so an update moves or edits the
 * existing shape instead of drawing a new one.
 */

/** a person's sticky on the board (for flowing around it) */
export const STICKY = 200
const PAD = 32
const FRAME_GAP = 112
/** rows of frames are at most this wide */
export const ROW_W = 2600
const CARD = { w: 300, h: 168, gap: 16 }
/** a gist longer than this is cut, so the card's text never spills out */
const GIST_CHARS = 120

export const sid = (key: string) => createShapeId(key)

type Text = { lines: { text: string; bold?: boolean }[] }

export type FramePlan = {
  key: string
  id: TLShapeId
  name: string
  color: 'black' | 'blue'
  x: number
  y: number
  w: number
  h: number
  target: ActivityTarget
  /** what's in it (for "reveal" and Claude's cursor) */
  refs: string[]
}

export type ItemPlan =
  | { kind: 'label'; id: TLShapeId; parent: TLShapeId; x: number; y: number; w: number; text: string }
  | {
      kind: 'geo'
      id: TLShapeId
      parent: TLShapeId
      x: number
      y: number
      w: number
      h: number
      geo: 'rectangle' | 'ellipse' | 'diamond' | 'oval' | 'cloud'
      color: 'black' | 'grey' | 'blue' | 'green' | 'red' | 'violet'
      fill: 'none' | 'semi' | 'solid'
      dash: 'solid' | 'dashed'
      text: Text
      ref: string
      segmentIds: string[]
    }
  | { kind: 'arrow'; id: TLShapeId; parent: TLShapeId; from: TLShapeId; to: TLShapeId; label?: string; ref: string }

export type Plan = { frames: FramePlan[]; items: ItemPlan[] }

export type Box = { x: number; y: number; w: number; h: number }

/** What's already on the page that Claude's frames must not land on. */
export type Surroundings = {
  /** people's own shapes on the page */
  obstacles: Box[]
  /** Claude's frames someone dragged somewhere: they stay put, and the rest flows around them */
  pinned: Map<TLShapeId, Box>
}

/** The ids sync and the overlays use for a ref (topic id, node id…). */
export const shapeIdFor = {
  topic: (id: string) => sid(`topic:${id}`),
  node: (diagramId: string, id: string) => sid(`node:${diagramId}:${id}`),
  milestone: (id: string) => sid(`ms:${id}`),
}

export function plan(room: Room, around: Surroundings = { obstacles: [], pinned: new Map() }): Plan {
  const { board } = room
  const frames: FramePlan[] = []
  const items: ItemPlan[] = []

  // ── agenda ──────────────────────────────────────────────────────────────
  // the topic being discussed now (none once the meeting has ended)
  const current = room.status === 'ended' ? undefined : (board.currentTopicId ?? board.topics.at(-1)?.id)
  if (board.topics.length) frames.push(agendaFrame(board.topics, current, items))

  // ── diagrams, in topic order ────────────────────────────────────────────
  const topicAt = new Map(board.topics.map((t, i) => [t.id, i]))
  const order = (d: Diagram) => (d.topicId !== undefined && topicAt.has(d.topicId) ? topicAt.get(d.topicId)! : board.topics.length)
  const diagrams = board.diagrams
    .map((d, i) => ({ d, i }))
    .filter(({ d }) => d.nodes.length)
    .sort((a, b) => order(a.d) - order(b.d) || a.i - b.i)
    .map(({ d }) => d)
  for (const diagram of diagrams) frames.push(diagramFrame(diagram, items))

  // ── comparisons ─────────────────────────────────────────────────────────
  for (const comparison of board.comparisons) frames.push(comparisonFrame(comparison, items))

  // ── timeline ────────────────────────────────────────────────────────────
  const milestones = board.milestones
  if (milestones.length) {
    const id = sid('frame:timeline')
    const W = 200
    const H = 92
    const STEP = W + 64
    frames.push({
      key: 'timeline',
      id,
      name: 'Timeline',
      color: 'black',
      x: 0,
      y: 0,
      w: PAD * 2 + milestones.length * STEP - 64,
      h: PAD * 2 + H,
      target: 'timeline',
      refs: milestones.map(milestone => milestone.id),
    })
    milestones.forEach((milestone, i) => {
      items.push({
        kind: 'geo',
        id: shapeIdFor.milestone(milestone.id),
        parent: id,
        x: PAD + i * STEP,
        y: PAD,
        w: W,
        h: H,
        geo: 'rectangle',
        color: 'black',
        fill: 'none',
        dash: 'solid',
        text: { lines: [{ text: milestone.date, bold: true }, { text: milestone.text }, ...(milestone.owner ? [{ text: milestone.owner }] : [])] },
        ref: milestone.id,
        segmentIds: milestone.segmentId ? [milestone.segmentId] : [],
      })
      if (i > 0) {
        const previous = milestones[i - 1]
        items.push({
          kind: 'arrow',
          id: sid(`ms-edge:${previous.id}->${milestone.id}`),
          parent: id,
          from: shapeIdFor.milestone(previous.id),
          to: shapeIdFor.milestone(milestone.id),
          ref: milestone.id,
        })
      }
    })
  }

  place(frames, around)
  return { frames, items }
}

/**
 * Place the frames: the agenda on a row of its own, then the rest in rows at
 * most ROW_W wide, each frame moved down past anything already there. A frame
 * someone dragged stays where they put it, and the rest flows around it.
 */
function place(frames: FramePlan[], around: Surroundings) {
  const taken: Box[] = [...around.obstacles]
  for (const frame of frames) {
    const at = around.pinned.get(frame.id)
    if (at) taken.push({ ...at, w: frame.w, h: frame.h })
  }
  let rowY = 0
  let x = 0
  let rowBottom = 0
  for (const frame of frames) {
    const at = around.pinned.get(frame.id)
    if (at) {
      frame.x = at.x
      frame.y = at.y
      continue
    }
    const newRow = x > 0 && (x + frame.w > ROW_W || frame.key === 'agenda')
    if (newRow) {
      rowY = rowBottom + FRAME_GAP
      x = 0
    }
    const y = freeY(taken, x, rowY, frame.w, frame.h)
    frame.x = x
    frame.y = y
    taken.push({ x, y, w: frame.w, h: frame.h })
    rowBottom = Math.max(rowBottom, y + frame.h)
    // the agenda has its row to itself
    x = frame.key === 'agenda' ? ROW_W + 1 : x + frame.w + FRAME_GAP
  }
}

/** The first y at or below `y` where a w×h box at x clears everything taken (with a gap). */
function freeY(taken: Box[], x: number, y: number, w: number, h: number) {
  const M = FRAME_GAP / 2
  for (let guard = 0; guard < 200; guard++) {
    const hit = taken.filter(box => x < box.x + box.w + M && box.x < x + w + M && y < box.y + box.h + M && box.y < y + h + M)
    if (!hit.length) return y
    y = Math.max(...hit.map(box => box.y + box.h + M))
  }
  return y
}

/** Mostly Arabic, Hebrew or Persian letters: the drawing reads right to left. */
export function isRtl(texts: string[]) {
  const all = texts.join(' ')
  const rtl = all.match(/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g)?.length ?? 0
  const letters = all.match(/\p{L}/gu)?.length ?? 0
  return letters > 0 && rtl / letters > 0.5
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…`)

/** The agenda: a numbered card per topic with its gist, the one being discussed now in violet. */
function agendaFrame(topics: Topic[], current: string | undefined, items: ItemPlan[]): FramePlan {
  const id = sid('frame:agenda')
  const perRow = Math.max(1, Math.floor((ROW_W - PAD * 2 + CARD.gap) / (CARD.w + CARD.gap)))
  const columns = Math.min(perRow, topics.length)
  const rows = Math.ceil(topics.length / perRow)
  const rtl = isRtl(topics.map(t => `${t.title} ${t.gist}`))
  topics.forEach((topic, i) => {
    const col = i % perRow
    const row = Math.floor(i / perRow)
    const slot = rtl ? columns - 1 - col : col
    const now = topic.id === current
    items.push({
      kind: 'geo',
      id: shapeIdFor.topic(topic.id),
      parent: id,
      x: PAD + slot * (CARD.w + CARD.gap),
      y: PAD + row * (CARD.h + CARD.gap),
      w: CARD.w,
      h: CARD.h,
      geo: 'rectangle',
      color: now ? 'violet' : 'black',
      fill: now ? 'semi' : 'none',
      dash: 'solid',
      text: { lines: [{ text: `${i + 1}. ${topic.title}`, bold: true }, ...(topic.gist ? [{ text: clip(topic.gist, GIST_CHARS) }] : [])] },
      ref: topic.id,
      segmentIds: topic.segmentId ? [topic.segmentId] : [],
    })
  })
  return {
    key: 'agenda',
    id,
    name: 'Agenda',
    color: 'black',
    x: 0,
    y: 0,
    w: PAD * 2 + columns * CARD.w + (columns - 1) * CARD.gap,
    h: PAD * 2 + rows * CARD.h + (rows - 1) * CARD.gap,
    target: 'topic',
    refs: topics.map(t => t.id),
  }
}

/** Arrow labels that only repeat the arrow ("then", "ثم"): not worth drawing. */
const EMPTY_LABELS = new Set(['then', 'next', 'and', 'after', 'afterwards', 'leads to', 'goes to', 'to', 'ثم', 'بعد', 'بعدها', 'بعد ذلك', 'و', 'ثم بعد ذلك'])
export function edgeLabel(label: string | undefined) {
  const clean = label?.trim().replace(/^[→>\-–—\s]+|[→>\-–—\s.]+$/g, '')
  if (!clean || EMPTY_LABELS.has(clean.toLowerCase())) return undefined
  return clean
}

/** One diagram in its own frame. Arabic diagrams flow right to left. */
function diagramFrame(diagram: Diagram, items: ItemPlan[]): FramePlan {
  const id = sid(`frame:diagram:${diagram.id}`)
  const rtl = isRtl([diagram.title, ...diagram.nodes.map(n => `${n.label} ${n.detail ?? ''}`)])
  const nodeId = (n: string) => shapeIdFor.node(diagram.id, n)
  for (const node of diagram.nodes) {
    const x = node.x ?? 0
    items.push({
      kind: 'geo',
      id: nodeId(node.id),
      parent: id,
      x: PAD + (rtl ? diagram.width - x - DIAGRAM_NODE.w : x),
      y: PAD + (node.y ?? 0),
      w: DIAGRAM_NODE.w,
      h: DIAGRAM_NODE.h,
      ...nodeStyle(node),
      text: { lines: [{ text: node.label, bold: true }, ...(node.detail ? [{ text: node.detail }] : [])] },
      ref: node.id,
      segmentIds: node.segmentIds,
    })
  }
  for (const edge of diagram.edges) {
    items.push({
      kind: 'arrow',
      id: sid(`edge:${diagram.id}:${edge.id}`),
      parent: id,
      from: nodeId(edge.from),
      to: nodeId(edge.to),
      label: edgeLabel(edge.label),
      ref: edge.id,
    })
  }
  return {
    key: `diagram:${diagram.id}`,
    id,
    name: diagram.title || 'Diagram',
    color: 'black',
    x: 0,
    y: 0,
    w: diagram.width + PAD * 2,
    h: diagram.height + PAD * 2,
    target: 'diagram',
    refs: [diagram.id, ...diagram.nodes.map(node => node.id)],
  }
}

function comparisonFrame(comparison: Comparison, items: ItemPlan[]): FramePlan {
  const id = sid(`frame:cmp:${comparison.id}`)
  const CRIT = 150
  const OPT = 220
  const ROW = 64
  const G = 8
  const top = PAD
  comparison.options.forEach((option, oi) => {
    items.push({
      kind: 'geo',
      id: sid(`cmp:${comparison.id}:h:${oi}`),
      parent: id,
      x: PAD + CRIT + G + oi * (OPT + G),
      y: top,
      w: OPT,
      h: ROW,
      geo: 'rectangle',
      color: option.chosen ? 'green' : 'black',
      fill: option.chosen ? 'semi' : 'none',
      dash: 'solid',
      text: { lines: [{ text: option.chosen ? `✓ ${option.label}` : option.label, bold: true }] },
      ref: comparison.id,
      segmentIds: comparison.segmentIds,
    })
  })
  comparison.rows.forEach((row, ri) => {
    const y = top + (ri + 1) * (ROW + G)
    items.push({ kind: 'label', id: sid(`cmp:${comparison.id}:r:${ri}`), parent: id, x: PAD, y: y + 18, w: CRIT, text: row.criterion })
    // one cell per option: set_comparison checks it, this keeps older saved boards inside the frame
    comparison.options.forEach((option, ci) => {
      const cell = row.cells[ci] ?? ''
      const chosen = option.chosen
      items.push({
        kind: 'geo',
        id: sid(`cmp:${comparison.id}:${ri}:${ci}`),
        parent: id,
        x: PAD + CRIT + G + ci * (OPT + G),
        y,
        w: OPT,
        h: ROW,
        geo: 'rectangle',
        color: chosen ? 'green' : 'grey',
        fill: 'none',
        dash: 'solid',
        text: { lines: [{ text: cell }] },
        ref: comparison.id,
        segmentIds: comparison.segmentIds,
      })
    })
  })
  return {
    key: `cmp:${comparison.id}`,
    id,
    name: comparison.title,
    color: 'black',
    x: 0,
    y: 0,
    w: PAD * 2 + CRIT + comparison.options.length * (OPT + G),
    h: PAD * 2 + (comparison.rows.length + 1) * (ROW + G) - G,
    target: 'comparison',
    refs: [comparison.id],
  }
}

function nodeStyle(node: DiagramNode): Pick<Extract<ItemPlan, { kind: 'geo' }>, 'geo' | 'color' | 'fill' | 'dash'> {
  switch (node.kind) {
    case 'store':
      return { geo: 'oval', color: 'blue', fill: 'semi', dash: 'solid' }
    case 'person':
      return { geo: 'ellipse', color: 'violet', fill: 'none', dash: 'solid' }
    case 'external':
      return { geo: 'rectangle', color: 'grey', fill: 'none', dash: 'dashed' }
    case 'decision':
      return { geo: 'diamond', color: 'blue', fill: 'none', dash: 'solid' }
    case 'risk':
      return { geo: 'rectangle', color: 'red', fill: 'semi', dash: 'dashed' }
    case 'step':
      return { geo: 'rectangle', color: 'grey', fill: 'none', dash: 'solid' }
    default:
      return { geo: 'rectangle', color: 'black', fill: 'none', dash: 'solid' }
  }
}
