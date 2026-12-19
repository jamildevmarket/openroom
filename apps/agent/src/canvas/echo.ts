import type { TLShape, TLShapeId } from '@tldraw/tlschema'

/**
 * Telling Claude's own writes from people's edits.
 *
 * Claude hears every change the sync server sends, and that includes, a beat
 * late, echoes of what Claude itself just wrote (the server rebases Claude's
 * pushes onto everyone else's). A glide writes a new position about 60 times a
 * second, so an echo can trail behind where Claude has already moved the
 * shape. Claude keeps a short history of what it wrote to each shape: a change
 * that matches something in it is an echo, anything else is a person.
 *
 *   Claude writes  x=100 → x=120 → x=140
 *   server echoes          x=120            ← in the history: Claude's
 *   a person drags                  x=300   ← not in it: pin it there
 */

/** how long an echo of Claude's own write can take to come back from the sync server */
const ECHO_MS = 3000

type Written = { parentId: string; x: number; y: number; at: number }

export class EchoFilter {
  private history = new Map<TLShapeId, Written[]>()

  /** Claude is about to write this shape. */
  remember(shape: TLShape) {
    const now = Date.now()
    const recent = this.recent(shape.id, now)
    recent.push({ parentId: shape.parentId, x: shape.x, y: shape.y, at: now })
    this.history.set(shape.id, recent)
  }

  /** A person moved this shape (or dropped it into another frame). */
  movedByPerson(shape: TLShape) {
    return !this.matches(shape.id, w => w.parentId === shape.parentId && Math.abs(w.x - shape.x) < 0.5 && Math.abs(w.y - shape.y) < 0.5)
  }

  clear() {
    this.history.clear()
  }

  /** Did Claude write this recently? The last thing it wrote counts however old it is. */
  private matches(id: TLShapeId, same: (w: Written) => boolean) {
    const all = this.history.get(id) ?? []
    const now = Date.now()
    return all.some((w, i) => same(w) && (now - w.at < ECHO_MS || i === all.length - 1))
  }

  private recent(id: TLShapeId, now: number) {
    const all = this.history.get(id) ?? []
    // keep the last write even when it's old: it's where Claude left the shape
    return all.filter((w, i) => now - w.at < ECHO_MS || i === all.length - 1)
  }
}
