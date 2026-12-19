import type {
  TLArrowBinding,
  TLArrowShape,
  TLArrowShapeProps,
  TLFrameShape,
  TLFrameShapeProps,
  TLGeoShape,
  TLGeoShapeProps,
  TLParentId,
  TLRichText,
  TLShape,
  TLShapeId,
  TLTextShape,
  TLTextShapeProps,
} from '@tldraw/tlschema'
import { createBindingId } from '@tldraw/tlschema'
import type { IndexKey, JsonObject } from '@tldraw/utils'
import { claudeMeta } from './ownership.ts'
import type { ItemPlan } from './plan.ts'

/**
 * Plan item → tldraw shape. There's no editor on the server to fill in
 * defaults, so every prop is spelled out, typed with tldraw's own shape types
 * (the store validates them again at runtime).
 *
 * Claude owns some props (`owns`: the text, colours, size) and rewrites them
 * when the item changes. The rest are only set when the shape is created; the
 * browsers adjust some of them, e.g. a box's growY when someone types in it.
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

// ── shapes ──────────────────────────────────────────────────────────────────

/** Where a new shape goes. */
export type Placement = { id: TLShapeId; parentId: TLParentId; index: IndexKey; x: number; y: number; opacity: number }

const base = (at: Placement) => ({ ...at, typeName: 'shape' as const, rotation: 0, isLocked: false })

export const textShape = (at: Placement, meta: JsonObject, props: TLTextShapeProps): TLTextShape => ({ ...base(at), type: 'text', meta, props })
export const geoShape = (at: Placement, meta: JsonObject, props: TLGeoShapeProps): TLGeoShape => ({ ...base(at), type: 'geo', meta, props })
export const frameShape = (at: Placement, meta: JsonObject, props: TLFrameShapeProps): TLFrameShape => ({ ...base(at), type: 'frame', meta, props })
export const arrowShape = (at: Placement, meta: JsonObject, props: TLArrowShapeProps): TLArrowShape => ({ ...base(at), type: 'arrow', meta, props })

/** One end of an arrow, stuck to the middle of a shape (tldraw draws it straight between their edges). */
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
    case 'text':
      return JSON.stringify(pick(spec.props, spec.owns))
    case 'geo':
      return JSON.stringify(pick(spec.props, spec.owns))
  }
}

/** A new shape for a spec. */
export function createShape(spec: ShapeSpec, at: Placement): TLShape {
  switch (spec.type) {
    case 'text':
      return textShape(at, spec.meta, spec.props)
    case 'geo':
      return geoShape(at, spec.meta, spec.props)
  }
}

/** An existing shape with Claude's props (and meta) rewritten; everything else stays as people left it. */
export function rewriteShape(shape: TLShape, spec: ShapeSpec): TLShape {
  if (spec.type === 'text' && shape.type === 'text') return { ...shape, meta: spec.meta, props: { ...shape.props, ...pick(spec.props, spec.owns) } }
  if (spec.type === 'geo' && shape.type === 'geo') return { ...shape, meta: spec.meta, props: { ...shape.props, ...pick(spec.props, spec.owns) } }
  return shape
}

/** One-line description of an item, sent to Claude when someone asks about a selection. */
function descOf(item: Exclude<ItemPlan, { kind: 'arrow' }>) {
  if (item.kind === 'label') return `label: ${item.text}`
  return `${item.ref}: ${item.text.lines.map(line => line.text).join(' · ')}`
}

export function specFor(item: Exclude<ItemPlan, { kind: 'arrow' }>): ShapeSpec {
  const desc = descOf(item)
  switch (item.kind) {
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

/** A straight arrow between two shapes, with an optional label at its middle. Claude owns the label and the look. */
export function arrowSpec(label?: string) {
  const props: TLArrowShapeProps = {
    kind: 'arc',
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
