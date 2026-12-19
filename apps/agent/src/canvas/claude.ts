import { transact } from '@tldraw/state'
import type { TLSocketRoom } from '@tldraw/sync-core'
import { TLDOCUMENT_ID, type TLBinding, type TLPageId, type TLParentId, type TLRecord, type TLShape, type TLShapeId } from '@tldraw/tlschema'
import { getIndexAbove, type IndexKey } from '@tldraw/utils'
import type { AgentStatus, Room } from '@openroom/shared'
import { Animator, FADE, FLY, GLIDE } from './animate.ts'
import { EchoFilter } from './echo.ts'
import { claudeMeta, isClaudes, PeoplesChoices } from './ownership.ts'
import { PeopleEdits } from './people.ts'
import { plan, STICKY, type Box, type FramePlan, type ItemPlan, type Plan, type Surroundings } from './plan.ts'
import { ClaudePresence } from './presence.ts'
import { CanvasSession, type CanvasConnection } from './session.ts'
import { arrowBinding, arrowShape, arrowSpec, createShape, frameShape, ownedKey, rewriteShape, specFor, type Placement } from './shapes.ts'

export { schema, type CanvasConnection } from './session.ts'

/**
 * Claude, as just another collaborator on the shared tldraw canvas.
 *
 * It joins the room the same way a browser does: a real sync client
 * (TLSyncClient) with its own copy of the document and its own presence, only
 * over an in-process socket (loopback.ts) instead of a WebSocket. Everyone sees
 * its cursor and name, what it has selected, and a "thinking…" bubble, and
 * can follow it like any other person.
 *
 * What it draws comes from the room: plan(room) says what should be on the
 * board, and Claude writes only the difference, as ordinary shapes. Claude owns
 * the content, people own the canvas:
 *
 *   - new shapes fade in, moved ones glide
 *   - a shape someone dragged stays where they put it, unless Claude explicitly
 *     moves it into another frame
 *   - a shape someone deleted stays deleted; undo brings it back
 *   - what an older board had and the plan no longer has (a sticky per note,
 *     the old single diagram) is taken off; the notes themselves stay
 *   - people's own drawings, and their copies of Claude's shapes, are never touched
 */

const PAGE = 'page:page' as TLPageId

export class ClaudeOnCanvas {
  private session: CanvasSession
  private loaded = false
  /** the room Claude draws (the room store updates it in place) */
  private room: Room | null = null

  // what Claude wrote, to tell its changes from people's
  /** per shape: the props Claude last wrote */
  private written = new Map<TLShapeId, string>()
  /** per shape: where Claude last put it */
  private placed = new Map<TLShapeId, string>()
  private echoes = new EchoFilter()
  private choices = new PeoplesChoices()
  private animator: Animator
  private people: PeopleEdits
  private presence = new ClaudePresence()
  private closed = false

  constructor(socketRoom: TLSocketRoom<TLRecord>) {
    this.animator = new Animator(
      id => this.shape(id),
      shapes => transact(() => this.put(shapes)),
    )
    const canvas = {
      shape: (id: TLShapeId) => this.shape(id),
      has: (id: TLShapeId) => this.store.has(id),
      put: (shapes: TLShape[]) => this.put(shapes),
    }
    this.people = new PeopleEdits(canvas, this.echoes, this.choices, this.animator)
    // join the canvas as a sync client; people's changes come back through it
    this.session = new CanvasSession(socketRoom, this.presence.record, {
      joined: fresh => this.joined(fresh),
      lost: () => this.lost(),
      remoteChanges: changes => {
        if (this.closed) return
        this.people.changed(changes)
        this.saveChoices()
      },
    })
  }

  // ── public ────────────────────────────────────────────────────────────────

  /** Draw the room's current state: plan it, write the difference. Cheap to call often. */
  render(room: Room) {
    this.room = room
    if (this.closed || !this.loaded) return
    try {
      const board = plan(room, this.surroundings())
      const changed = transact(() => {
        const ids = this.write(board)
        this.saveChoices()
        return ids
      })
      if (changed.length) this.lookAt(board, changed)
    } catch (err) {
      // a bad write shouldn't take the meeting down with it
      console.error('[canvas] Claude could not update the board:', err)
    }
  }

  /** Show what Claude is doing ("thinking…", "drawing…") next to its cursor. */
  setStatus(status: AgentStatus) {
    this.presence.setStatus(status)
  }

  /** Is Claude connected to the canvas? */
  get connection(): CanvasConnection {
    return this.session.connection
  }

  onConnectionChange(listener: (state: CanvasConnection) => void) {
    return this.session.onConnectionChange(listener)
  }

  /**
   * Leave the canvas for good (the meeting ended, or was deleted). Stops the
   * presence timer, animations and listeners, then hangs up the loopback socket so Claude's cursor leaves the
   * board. Safe to call more than once.
   */
  close() {
    if (this.closed) return
    this.closed = true
    this.presence.close()
    // finish what's mid-flight, so nothing is left half faded in
    if (this.loaded) this.animator.finish()
    else this.animator.stopAll()
    this.session.close()
  }

  private joined(fresh: boolean) {
    // the first time in, read what people did in earlier sessions; after a fresh start Claude already knows
    if (fresh) this.choices.load(this.store.get(TLDOCUMENT_ID))
    else this.choices.dirty = true
    this.loaded = true
    if (this.room) this.render(this.room)
  }

  /** The session lost its store: what Claude wrote and where is re-learned from the room. */
  private lost() {
    this.loaded = false
    this.animator.stopAll()
    this.written.clear()
    this.placed.clear()
    this.echoes.clear()
  }

  private get store() {
    return this.session.store
  }

  /** People's choices travel with the canvas (saved in the document's meta). */
  private saveChoices() {
    if (!this.choices.dirty || !this.loaded) return
    const doc = this.store.get(TLDOCUMENT_ID)
    if (doc) this.store.put([this.choices.savedIn(doc)])
  }

  // ── writing the plan ──────────────────────────────────────────────────────

  /** Write the difference between the plan and the canvas. Returns the items Claude changed. */
  private write(board: Plan): TLShapeId[] {
    const planned = new Set<string>([...board.frames.map(frame => frame.id), ...board.items.map(item => item.id)])
    this.retire(planned)
    for (const frame of board.frames) this.writeFrame(frame, board)
    const changed = board.items.filter(item => this.writeItem(item)).map(item => item.id)
    this.choices.keepOnly(planned)
    return changed
  }

  /** Take off the board what Claude drew and no longer plans. Only its own shapes: never people's, or their copies. */
  private retire(planned: Set<string>) {
    const retired = this.shapes().filter(shape => isClaudes(shape) && !planned.has(shape.id))
    if (!retired.length) return
    const gone = new Set<string>(retired.map(shape => shape.id))
    // a frame Claude removes would take its children with it: lift out what should survive
    const lifted = this.shapes()
      .filter(shape => gone.has(shape.parentId) && !gone.has(shape.id))
      .map(shape => this.reparent(shape, PAGE))
    if (lifted.length) this.put(lifted)
    const bindings = this.store
      .allRecords()
      .filter((record): record is TLBinding => record.typeName === 'binding' && (gone.has(record.fromId) || gone.has(record.toId)))
    this.store.remove([...bindings.map(binding => binding.id), ...retired.map(shape => shape.id)])
    for (const shape of retired) this.animator.stop(shape.id)
  }

  private writeFrame(frame: FramePlan, board: Plan) {
    if (this.choices.dismissed.has(frame.id)) {
      // someone deleted this frame: it comes back only when there's something new to put in it
      const fresh = board.items.some(
        item => item.parent === frame.id && item.kind !== 'label' && item.kind !== 'arrow' && !this.choices.dismissed.has(item.id) && !this.shape(item.id),
      )
      if (!fresh) return
      this.choices.undismiss(frame.id)
      for (const item of board.items) if (item.parent === frame.id && item.kind === 'label') this.choices.undismiss(item.id)
    }
    const props = { w: frame.w, h: frame.h, name: frame.name, color: frame.color }
    const meta = claudeMeta({ target: frame.target, refs: frame.refs })
    const key = JSON.stringify(props)
    const at = `${frame.x},${frame.y}`
    let shape = this.shape(frame.id)
    if (!shape) {
      this.put([frameShape({ id: frame.id, parentId: PAGE, index: this.nextIndex(PAGE), x: frame.x, y: frame.y, opacity: 0 }, meta, props)])
      this.animator.start(frame.id, { opacity: 1 }, FADE)
    } else if (shape.type === 'frame') {
      // tldraw drops a frame into whatever frame is under it when someone drags it: Claude's frames sit on the page
      const parent = shape.parentId === PAGE ? undefined : this.shape(shape.parentId as TLShapeId)
      if (parent && isClaudes(parent)) {
        shape = this.reparent(shape, PAGE)
        this.put([shape])
      }
      const moved = at !== this.placed.get(frame.id) && !this.choices.pinned.has(frame.id)
      if (key !== this.written.get(frame.id) || moved) {
        this.put([{ ...shape, meta, props: { ...shape.props, name: frame.name, color: frame.color } }])
        this.animator.start(frame.id, { opacity: 1, w: frame.w, h: frame.h, ...(moved ? { x: frame.x, y: frame.y } : {}) }, GLIDE)
      }
    }
    this.written.set(frame.id, key)
    this.placed.set(frame.id, at)
  }

  /** Returns true when Claude changed this item (new, edited, or moved to another frame). */
  private writeItem(item: ItemPlan): boolean {
    if (this.choices.dismissed.has(item.id) || !this.shape(item.parent)) return false
    if (item.kind === 'arrow') return this.writeArrow(item)

    const spec = specFor(item)
    const key = ownedKey(spec)
    const at = `${item.parent}|${item.x},${item.y}`
    let shape = this.shape(item.id)

    if (!shape) {
      this.put([createShape(spec, { id: item.id, parentId: item.parent, index: this.nextIndex(item.parent), x: item.x, y: item.y - 14, opacity: 0 })])
      this.animator.start(item.id, { y: item.y, opacity: 1 }, FADE)
      this.written.set(item.id, key)
      this.placed.set(item.id, at)
      return item.kind !== 'label'
    }

    let changed = false
    if (key !== this.written.get(item.id)) {
      shape = rewriteShape(shape, spec)
      this.put([shape])
      this.written.set(item.id, key)
      changed = item.kind !== 'label'
    }

    if (at !== this.placed.get(item.id)) {
      if (shape.parentId !== item.parent) {
        // Claude moved it to another frame: it flies there, even if someone had moved it
        this.put([this.reparent(shape, item.parent)])
        this.animator.start(item.id, { x: item.x, y: item.y, opacity: 1 }, FLY)
        this.choices.unpin(item.id)
        changed = true
      } else if (!this.choices.pinned.has(item.id)) {
        // making room for something else
        this.animator.start(item.id, { x: item.x, y: item.y, opacity: 1 }, GLIDE)
      }
      this.placed.set(item.id, at)
    }
    return changed
  }

  private writeArrow(item: Extract<ItemPlan, { kind: 'arrow' }>) {
    if (!this.shape(item.from) || !this.shape(item.to)) return false
    const { props, owned } = arrowSpec(item.label)
    const key = JSON.stringify(owned)
    const shape = this.shape(item.id)
    if (!shape) {
      const at: Placement = { id: item.id, parentId: item.parent, index: this.nextIndex(item.parent), x: 0, y: 0, opacity: 0 }
      this.put([
        arrowShape(at, claudeMeta({ ref: item.ref }), props),
        arrowBinding(item.id, 'start', item.from),
        arrowBinding(item.id, 'end', item.to),
      ])
      this.animator.start(item.id, { opacity: 1 }, FADE)
      this.written.set(item.id, key)
      return true
    }
    if (key === this.written.get(item.id) || shape.type !== 'arrow') return false
    this.put([{ ...shape, props: { ...shape.props, ...owned } }])
    this.written.set(item.id, key)
    return true
  }

  /** People's shapes on the page, and Claude's frames someone moved, for plan() to flow around. */
  private surroundings(): Surroundings {
    const obstacles: Surroundings['obstacles'] = []
    const pinned: Surroundings['pinned'] = new Map()
    for (const shape of this.shapes()) {
      if (shape.parentId !== PAGE) continue
      if (isClaudes(shape)) {
        if (shape.type === 'frame' && this.choices.pinned.has(shape.id)) {
          pinned.set(shape.id, { x: shape.x, y: shape.y, w: shape.props.w, h: shape.props.h })
        }
        continue
      }
      const box = roughBounds(shape)
      if (box) obstacles.push(box)
    }
    return { obstacles, pinned }
  }

  // ── store helpers ─────────────────────────────────────────────────────────

  private shapes() {
    return this.store.allRecords().filter((record): record is TLShape => record.typeName === 'shape')
  }

  private shape(id: TLShapeId): TLShape | undefined {
    const record = this.store.get(id)
    return record?.typeName === 'shape' ? record : undefined
  }

  /** Put shapes, remembering where Claude put them (so their echoes aren't mistaken for people). */
  private put(records: TLRecord[]) {
    for (const record of records) if (record.typeName === 'shape') this.echoes.remember(record)
    this.store.put(records)
  }

  private nextIndex(parentId: TLParentId): IndexKey {
    let top: IndexKey | null = null
    for (const shape of this.shapes()) if (shape.parentId === parentId && (!top || shape.index > top)) top = shape.index
    return getIndexAbove(top)
  }

  /** Page position of a shape (frames aren't rotated, so it's a sum of offsets). */
  private pagePos(id: TLParentId): { x: number; y: number } {
    const shape = this.shape(id as TLShapeId)
    if (!shape) return { x: 0, y: 0 }
    const parent = this.pagePos(shape.parentId)
    return { x: parent.x + shape.x, y: parent.y + shape.y }
  }

  /** Move a shape under a new parent without it jumping on screen. */
  private reparent<S extends TLShape>(shape: S, parentId: TLParentId): S {
    const abs = this.pagePos(shape.id)
    const base = parentId === PAGE ? { x: 0, y: 0 } : this.pagePos(parentId)
    return { ...shape, parentId, index: this.nextIndex(parentId), x: abs.x - base.x, y: abs.y - base.y }
  }

  // ── presence ──────────────────────────────────────────────────────────────

  /** Point at what just changed: cursor, selection, and (for followers) the camera. */
  private lookAt(board: Plan, ids: TLShapeId[]) {
    const boxes = ids.map(id => this.plannedBox(board, id)).filter((box): box is Box => !!box)
    const frames = [...new Set(ids.map(id => board.items.find(item => item.id === id)?.parent ?? id))]
      .map(id => board.frames.find(frame => frame.id === id))
      .filter((frame): frame is FramePlan => !!frame)
      .map(frame => this.frameBox(frame))
    this.presence.lookAt(
      boxes,
      frames,
      ids.filter(id => !id.includes('label')),
    )
  }

  /** Where a frame is now (it may have been dragged), at its planned size. */
  private frameBox(frame: FramePlan): Box {
    const shape = this.shape(frame.id)
    return { x: shape?.x ?? frame.x, y: shape?.y ?? frame.y, w: frame.w, h: frame.h }
  }

  /** Where an item ends up (it may still be mid-flight). */
  private plannedBox(board: Plan, id: TLShapeId): Box | null {
    const item = board.items.find(i => i.id === id)
    if (!item || item.kind === 'arrow') {
      const frame = board.frames.find(f => f.id === id)
      return frame ? this.frameBox(frame) : null
    }
    const frame = board.frames.find(f => f.id === item.parent)
    if (!frame) return null
    const frameAt = this.frameBox(frame)
    const shape = this.shape(item.id)
    const keptWhereMoved = shape && this.choices.pinned.has(item.id) && shape.parentId === item.parent
    const x = frameAt.x + (keptWhereMoved ? shape.x : item.x)
    const y = frameAt.y + (keptWhereMoved ? shape.y : item.y)
    const size = item.kind === 'label' ? { w: item.w, h: 24 } : { w: item.w, h: item.h }
    return { x, y, ...size }
  }
}

/**
 * A person's shape's page box, from its props (there's no editor on the server
 * to measure text). Freehand strokes and arrows are skipped: people draw over
 * the board all the time, and those shouldn't push Claude's frames around.
 */
function roughBounds(shape: TLShape): Box | null {
  const { x, y } = shape
  switch (shape.type) {
    case 'note': {
      const { growY, scale } = shape.props
      return { x, y, w: STICKY * scale, h: (STICKY + growY) * scale }
    }
    case 'text':
      return { x, y, w: shape.props.w * shape.props.scale, h: 60 * shape.props.scale }
    case 'geo':
      return { x, y, w: shape.props.w, h: shape.props.h + shape.props.growY }
    case 'frame':
    case 'image':
    case 'video':
    case 'embed':
    case 'bookmark':
      return shape.props.w && shape.props.h ? { x, y, w: shape.props.w, h: shape.props.h } : null
    default:
      return null
  }
}
