import type { RecordsDiff } from '@tldraw/store'
import type { TLRecord, TLShape, TLShapeId } from '@tldraw/tlschema'
import type { Animator } from './animate.ts'
import type { EchoFilter } from './echo.ts'
import { isClaudes, isMarkedByClaude, isPlannedId, unmarked, type PeoplesChoices } from './ownership.ts'

/**
 * What people do to Claude's shapes, and how Claude takes it:
 *
 *   drag one         it stays where they put it (pinned), fully visible
 *   delete one       it stays deleted
 *   undo a delete    it's welcome back
 *   copy one         the copy is theirs, not Claude's
 *
 * Only changes from the sync server arrive here. They include late echoes of
 * Claude's own writes, which the echo filter tells apart.
 */

/** The parts of Claude's canvas client this needs. */
export type Canvas = {
  shape(id: TLShapeId): TLShape | undefined
  has(id: TLShapeId): boolean
  put(shapes: TLShape[]): void
}

export class PeopleEdits {
  constructor(
    private canvas: Canvas,
    private echoes: EchoFilter,
    private choices: PeoplesChoices,
    private animator: Animator,
  ) {}

  changed(changes: RecordsDiff<TLRecord>) {
    const unmark: TLShapeId[] = []
    const opaque: TLShapeId[] = []

    for (const record of Object.values(changes.added)) {
      if (record.typeName !== 'shape' || !isMarkedByClaude(record)) continue
      // tldraw copies meta: a duplicate or paste of Claude's shape is the person's own shape
      if (!isPlannedId(record.id)) unmark.push(record.id)
      // one of Claude's shapes came back: someone pressed undo
      else this.choices.undismiss(record.id)
    }

    for (const [before, after] of Object.values(changes.updated)) {
      if (after.typeName !== 'shape' || before.typeName !== 'shape' || !isClaudes(after) || after.type === 'arrow') continue
      if (this.echoes.movedByPerson(after)) {
        // someone dragged it: it stays where they put it (even if they grabbed it mid fade-in)
        this.animator.stop(after.id)
        this.choices.pin(after.id)
        this.echoes.remember(after)
        if (after.opacity < 1) opaque.push(after.id)
      }
    }

    for (const record of Object.values(changes.removed)) {
      if (record.typeName !== 'shape' || !isClaudes(record) || this.canvas.has(record.id)) continue
      // someone deleted it: it stays deleted
      this.animator.stop(record.id)
      this.choices.dismiss(record.id)
    }

    // write back once this change has settled, never from inside it
    if (unmark.length || opaque.length) queueMicrotask(() => this.fix(unmark, opaque))
  }

  /** Copies lose Claude's mark; a shape grabbed mid fade-in becomes fully visible. */
  private fix(unmark: TLShapeId[], opaque: TLShapeId[]) {
    const fixes: TLShape[] = []
    for (const id of unmark) {
      const shape = this.canvas.shape(id)
      if (shape) fixes.push({ ...shape, meta: unmarked(shape.meta) })
    }
    for (const id of opaque) {
      const shape = this.canvas.shape(id)
      if (shape && shape.opacity < 1) fixes.push({ ...shape, opacity: 1 })
    }
    if (fixes.length) this.canvas.put(fixes)
  }
}
