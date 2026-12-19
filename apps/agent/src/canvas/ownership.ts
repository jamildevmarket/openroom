import type { TLDocument, TLShape, TLShapeId } from '@tldraw/tlschema'
import type { JsonObject } from '@tldraw/utils'

/**
 * Who owns what on the shared canvas.
 *
 * Claude marks what it draws with `meta.byClaude`. The mark alone proves
 * nothing: tldraw copies meta when someone duplicates or pastes a shape. The id
 * does: Claude's ids come from the plan ("shape:note:<id>", "shape:frame:notes"),
 * and a copy always gets a fresh random id from tldraw, which never has a second
 * ':' in it. So Claude only ever edits or removes shapes it created, and a
 * person's copy of one of Claude's shapes is theirs.
 */

/** Claude's mark. Boards saved before the rename used `meta.or`, so either counts. */
export const isMarkedByClaude = (shape: TLShape) => shape.meta.byClaude === true || shape.meta.or === true

/** An id plan() made: "shape:<kind>:<key>". */
export const isPlannedId = (id: string) => id.indexOf(':', 'shape:'.length) !== -1

/** One of Claude's own shapes, not a person's copy of one. */
export const isClaudes = (shape: TLShape) => isMarkedByClaude(shape) && isPlannedId(shape.id)

/** Meta for a shape Claude draws. */
export const claudeMeta = (fields: JsonObject): JsonObject => ({ byClaude: true, ...fields })

/** The same meta without Claude's mark: a person's copy becomes an ordinary shape. */
export function unmarked(meta: JsonObject): JsonObject {
  const { byClaude: _byClaude, or: _or, ...rest } = meta
  return rest
}

/**
 * What people did to Claude's shapes that Claude has to keep respecting:
 *   pinned     shapes someone moved: they stay where that person put them
 *   dismissed  shapes someone deleted: Claude doesn't draw them again
 *
 * It's kept in the tldraw document's meta, so it's saved with the canvas and a
 * restart doesn't bring deleted frames back or undo people's moves.
 */
export class PeoplesChoices {
  readonly pinned = new Set<TLShapeId>()
  readonly dismissed = new Set<TLShapeId>()
  /** changed since the last save */
  dirty = false

  pin(id: TLShapeId) {
    if (this.pinned.has(id)) return
    this.pinned.add(id)
    this.dirty = true
  }

  unpin(id: TLShapeId) {
    if (this.pinned.delete(id)) this.dirty = true
  }

  dismiss(id: TLShapeId) {
    if (this.dismissed.has(id)) return
    this.dismissed.add(id)
    this.dirty = true
  }

  undismiss(id: TLShapeId) {
    if (this.dismissed.delete(id)) this.dirty = true
  }

  /** Forget shapes Claude no longer plans: if one comes back, it's new. */
  keepOnly(planned: Set<string>) {
    for (const set of [this.pinned, this.dismissed]) {
      for (const id of set) {
        if (planned.has(id)) continue
        set.delete(id)
        this.dirty = true
      }
    }
  }

  /** Read what an earlier session saved in the document. */
  load(doc: TLDocument | undefined) {
    const saved = doc?.meta.claude
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return
    for (const [key, set] of [['pinned', this.pinned], ['dismissed', this.dismissed]] as const) {
      const ids = saved[key]
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string' && isPlannedId(id)) set.add(id as TLShapeId)
    }
  }

  /** The document with these choices saved in its meta. */
  savedIn(doc: TLDocument): TLDocument {
    this.dirty = false
    return { ...doc, meta: { ...doc.meta, claude: { pinned: [...this.pinned], dismissed: [...this.dismissed] } } }
  }
}
