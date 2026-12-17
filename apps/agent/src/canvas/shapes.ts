import type {
  TLArrowBinding,
  TLArrowShape,
  TLArrowShapeProps,
  TLFrameShape,
  TLFrameShapeProps,
  TLGeoShape,
  TLGeoShapeProps,
  TLNoteShape,
  TLNoteShapeProps,
  TLParentId,
  TLRichText,
  TLShape,
  TLShapeId,
  TLTextShape,
  TLTextShapeProps,
} from '@tldraw/tlschema'
import { createBindingId } from '@tldraw/tlschema'
import type { IndexKey, JsonObject } from '@tldraw/utils'
import { NOTE_COLOR, noteSegmentIds, ownerDue, type Note } from '@openroom/shared'
import { claudeMeta } from './ownership.ts'
import { STICKY, type ItemPlan } from './plan.ts'

/**
 * Plan item → tldraw shape. There's no editor on the server to fill in
 * defaults, so every prop is spelled out, typed with tldraw's own shape types
 * (the store validates them again at runtime).
 *
 * Claude owns some props (`owns`: the text, colours, size) and rewrites them
 * when the item changes. The rest are only set when the shape is created; the
 * browsers adjust some of them, e.g. a sticky's growY when someone types in it.
 */

type Line = { text: string; bold?: boolean }

export function rich(lines: Line[]): TLRichText {
  return {
    type: 'doc',
    content: lines.map(line => ({
      type: 'paragraph',
      ...(line.text ? { content: [{ type: 'text', text: line.text, ...(line.bold ? { marks: [{ type: 'bold' }] } : {}) }] } : {}),
    })),
  }
}

/** A rich text's paragraphs as plain strings. */
export function paragraphs(text: TLRichText): string[] {
  const plain = (node: unknown): string => {
    if (!node || typeof node !== 'object') return ''
    if ('text' in node && typeof node.text === 'string') return node.text
    if ('content' in node && Array.isArray(node.content)) return node.content.map(plain).join('')
    return ''
  }
  return (Array.isArray(text.content) ? text.content : []).map(plain)
}


/** What a sticky says: a bold header for its kind, the note, who said it. */
export function stickyLines(note: Note, speaker?: string): Line[] {
  const body = note.editedText ?? note.text
  const by = speaker ? [{ text: '' }, { text: `— ${speaker}` }] : []
  switch (note.kind) {
    case 'idea':
      return [{ text: body }, ...by]
    case 'decision':
      return [{ text: 'Decided', bold: true }, { text: body }, ...by]
    case 'action':
      return [{ text: ownerDue(note.owner, note.due) || 'Action', bold: true }, { text: body }]
    case 'question':
      return note.answer
        ? [{ text: 'Answered', bold: true }, { text: body }, { text: `→ ${note.answer.text}` }]
        : [{ text: 'Open question', bold: true }, { text: body }, ...by]
    case 'number':
      return [{ text: note.value ?? '', bold: true }, { text: body }]
  }
}

/**
 * The note text in a sticky someone rewrote: what they typed, without the
 * header and the "— speaker" line Claude put around it.
 */
export function editedNoteText(text: TLRichText, note: Note, speaker?: string): string {
  const lines = paragraphs(text)
  const claude = stickyLines(note, speaker)
  if (claude[0]?.bold && lines[0]?.trim() === claude[0].text) lines.shift()
  const byline = speaker ? `— ${speaker}` : null
  while (lines.length && (!lines.at(-1)!.trim() || lines.at(-1)!.trim() === byline)) lines.pop()
  return lines.join('\n').trim()
}

// ── fitting text on a sticky ─────────────────────────────────────────────────

/*
 * A sticky is 200×200 and tldraw only grows it when a browser measures the
 * text, which never happens for one Claude writes. The board stacks stickies on
 * a fixed grid, so the text has to fit: shrink the font for long notes (that's
 * what tldraw's fontSizeAdjustment is for) and shorten what still doesn't fit.
 * Size "s" is 18px at line height 1.35, with 16px padding.
 */
const FONT_PX = 18
const LINE_HEIGHT = 1.35
const TEXT_W = STICKY - 2 * 16
const TEXT_H = STICKY - 16 - 8
/** average glyph width of the sans font, in ems (a little generous, so wrapping is never underestimated) */
const GLYPH_EM = 0.53
const SCALES = [1, 0.9, 0.8, 0.7]

/** Lines a paragraph takes when wrapped at `perLine` characters, word by word. */
function wrappedLines(text: string, perLine: number) {
  let lines = 1
  let used = 0
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const len = word.length
    if (used && used + 1 + len > perLine) {
      lines++
      used = 0
    }
    used += (used ? 1 : 0) + len
    while (used > perLine) {
      lines++
      used -= perLine
    }
  }
  return lines
}

function fits(lines: Line[], scale: number) {
  const perLine = Math.floor(TEXT_W / (FONT_PX * scale * GLYPH_EM))
  const rows = lines.reduce((sum, line) => sum + wrappedLines(line.text, perLine), 0)
  return rows * FONT_PX * scale * LINE_HEIGHT <= TEXT_H
}

/** The lines and font scale that fit on one sticky. The longest line is shortened as a last resort. */
export function fitSticky(lines: Line[]): { lines: Line[]; fontSizeAdjustment: number } {
  for (const scale of SCALES) if (fits(lines, scale)) return { lines, fontSizeAdjustment: scale }
  const smallest = SCALES.at(-1)!
  const fitted = lines.map(line => ({ ...line }))
  const longest = fitted.reduce((a, b) => (b.text.length > a.text.length ? b : a))
  const words = longest.text.split(/\s+/)
  while (words.length > 1 && !fits(fitted, smallest)) {
    words.pop()
    longest.text = `${words.join(' ')}…`
  }
  return { lines: fitted, fontSizeAdjustment: smallest }
}

// ── shapes ──────────────────────────────────────────────────────────────────

/** Where a new shape goes. */
export type Placement = { id: TLShapeId; parentId: TLParentId; index: IndexKey; x: number; y: number; opacity: number }

const base = (at: Placement) => ({ ...at, typeName: 'shape' as const, rotation: 0, isLocked: false })

export const noteShape = (at: Placement, meta: JsonObject, props: TLNoteShapeProps): TLNoteShape => ({ ...base(at), type: 'note', meta, props })
export const textShape = (at: Placement, meta: JsonObject, props: TLTextShapeProps): TLTextShape => ({ ...base(at), type: 'text', meta, props })
export const geoShape = (at: Placement, meta: JsonObject, props: TLGeoShapeProps): TLGeoShape => ({ ...base(at), type: 'geo', meta, props })
export const frameShape = (at: Placement, meta: JsonObject, props: TLFrameShapeProps): TLFrameShape => ({ ...base(at), type: 'frame', meta, props })
export const arrowShape = (at: Placement, meta: JsonObject, props: TLArrowShapeProps): TLArrowShape => ({ ...base(at), type: 'arrow', meta, props })

/** One end of an arrow, stuck to the middle of a shape (tldraw routes the elbow itself). */
export function arrowBinding(arrow: TLShapeId, terminal: 'start' | 'end', target: TLShapeId): TLArrowBinding {
  return {
    id: createBindingId(`${arrow.slice('shape:'.length)}:${terminal}`),
    typeName: 'binding',
    type: 'arrow',
    fromId: arrow,
    toId: target,
    meta: {},
    props: { terminal, normalizedAnchor: { x: 0.5, y: 0.5 }, isPrecise: false, isExact: false, snap: 'none' },
  }
}

/** A shape Claude draws for a plan item: its full props, and which of them Claude keeps up to date. */
export type ShapeSpec =
  | { type: 'note'; meta: JsonObject; props: TLNoteShapeProps; owns: readonly (keyof TLNoteShapeProps)[] }
  | { type: 'text'; meta: JsonObject; props: TLTextShapeProps; owns: readonly (keyof TLTextShapeProps)[] }
  | { type: 'geo'; meta: JsonObject; props: TLGeoShapeProps; owns: readonly (keyof TLGeoShapeProps)[] }

function pick<T extends object, K extends keyof T>(from: T, keys: readonly K[]): Partial<T> {
  const out: Partial<T> = {}
  for (const key of keys) out[key] = from[key]
  return out
}

/** The props Claude owns, as a string: when it changes, Claude rewrites them. */
export function ownedKey(spec: ShapeSpec): string {
  switch (spec.type) {
    case 'note':
      return JSON.stringify(pick(spec.props, spec.owns))
    case 'text':
      return JSON.stringify(pick(spec.props, spec.owns))
    case 'geo':
      return JSON.stringify(pick(spec.props, spec.owns))
  }
}

/** A new shape for a spec. */
export function createShape(spec: ShapeSpec, at: Placement): TLShape {
  switch (spec.type) {
    case 'note':
      return noteShape(at, spec.meta, spec.props)
    case 'text':
      return textShape(at, spec.meta, spec.props)
    case 'geo':
      return geoShape(at, spec.meta, spec.props)
  }
}

/** An existing shape with Claude's props (and meta) rewritten; everything else stays as people left it. */
export function rewriteShape(shape: TLShape, spec: ShapeSpec): TLShape {
  if (spec.type === 'note' && shape.type === 'note') return { ...shape, meta: spec.meta, props: { ...shape.props, ...pick(spec.props, spec.owns) } }
  if (spec.type === 'text' && shape.type === 'text') return { ...shape, meta: spec.meta, props: { ...shape.props, ...pick(spec.props, spec.owns) } }
  if (spec.type === 'geo' && shape.type === 'geo') return { ...shape, meta: spec.meta, props: { ...shape.props, ...pick(spec.props, spec.owns) } }
  return shape
}

/** One-line description of an item, sent to Claude when someone asks about a selection. */
function descOf(item: Exclude<ItemPlan, { kind: 'arrow' }>) {
  if (item.kind === 'sticky') {
    const note = item.note
    const who = ownerDue(note.owner, note.due)
    return `sticky ${note.id} (${note.kind}): ${note.value ? `${note.value} ` : ''}${note.editedText ?? note.text}${who ? `, ${who}` : ''}`
  }
  if (item.kind === 'label') return `label: ${item.text}`
  return `${item.ref}: ${item.text.lines.map(line => line.text).join(' · ')}`
}

const STICKY_STYLE = ['color', 'labelColor', 'size', 'font', 'align', 'verticalAlign'] as const

export function specFor(item: Exclude<ItemPlan, { kind: 'arrow' }>): ShapeSpec {
  const desc = descOf(item)
  switch (item.kind) {
    case 'sticky': {
      const { lines, fontSizeAdjustment } = fitSticky(stickyLines(item.note, item.speaker))
      return {
        type: 'note',
        meta: claudeMeta({ ref: item.note.id, segmentIds: noteSegmentIds(item.note), noteId: item.note.id, desc }),
        props: {
          color: NOTE_COLOR[item.note.kind].tldraw,
          labelColor: 'black',
          size: 's',
          font: 'sans',
          align: 'start',
          verticalAlign: 'start',
          richText: rich(lines),
          fontSizeAdjustment,
          growY: 0,
          url: '',
          scale: 1,
          textLastEditedBy: null,
        },
        // once someone has rewritten a sticky, its text (and how big it is) is theirs
        owns: item.note.editedText === undefined ? [...STICKY_STYLE, 'richText', 'fontSizeAdjustment', 'growY'] : STICKY_STYLE,
      }
    }
    case 'label':
      return {
        type: 'text',
        meta: claudeMeta({ ref: '', desc }),
        props: {
          color: 'grey',
          size: 's',
          font: 'sans',
          textAlign: 'start',
          autoSize: false,
          w: item.w,
          richText: rich([{ text: item.text, bold: true }]),
          scale: 1,
        },
        owns: ['color', 'size', 'font', 'textAlign', 'autoSize', 'w', 'richText'],
      }
    case 'geo':
      return {
        type: 'geo',
        meta: claudeMeta({ ref: item.ref, segmentIds: item.segmentIds, desc }),
        props: {
          geo: item.geo,
          w: item.w,
          h: item.h,
          color: item.color,
          labelColor: 'black',
          fill: item.fill,
          dash: item.dash,
          size: 's',
          font: 'sans',
          align: 'middle',
          verticalAlign: 'middle',
          richText: rich(item.text.lines),
          url: '',
          growY: 0,
          scale: 1,
          flipX: false,
          flipY: false,
        },
        owns: ['geo', 'w', 'h', 'color', 'labelColor', 'fill', 'dash', 'size', 'font', 'align', 'verticalAlign', 'richText'],
      }
  }
}

/** An elbow arrow between two shapes, with an optional label. Claude owns the label and the look. */
export function arrowSpec(label?: string) {
  const props: TLArrowShapeProps = {
    kind: 'elbow',
    color: 'grey',
    labelColor: 'grey',
    size: 's',
    font: 'sans',
    richText: rich([{ text: label ?? '' }]),
    fill: 'none',
    dash: 'solid',
    arrowheadStart: 'none',
    arrowheadEnd: 'arrow',
    start: { x: 0, y: 0 },
    end: { x: 100, y: 0 },
    bend: 0,
    labelPosition: 0.5,
    scale: 1,
    elbowMidPoint: 0.5,
  }
  const owns = ['kind', 'color', 'labelColor', 'size', 'font', 'richText'] as const
  return { props, owned: pick(props, owns) }
}
