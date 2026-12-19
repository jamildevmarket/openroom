import type { TLShape, TLShapeId } from '@tldraw/tlschema'

/**
 * Claude moves shapes the way a person would: you see them travel. Each frame
 * is an ordinary write to the shared store, so every browser sees the same
 * motion (and the echo filter knows each position is Claude's).
 */

const ease = {
  out: (t: number) => 1 - (1 - t) ** 3,
  inOut: (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2),
}

export type Motion = { ms: number; ease: (t: number) => number }

/** a new shape appears */
export const FADE: Motion = { ms: 320, ease: ease.out }
/** a shape makes room for something else */
export const GLIDE: Motion = { ms: 520, ease: ease.inOut }
/** a shape Claude moves into another frame flies there */
export const FLY: Motion = { ms: 900, ease: ease.inOut }

/** What Claude animates: position, opacity, and a frame's size. */
export type Tween = { x?: number; y?: number; opacity?: number; w?: number; h?: number }
type Key = keyof Tween
const KEYS: Key[] = ['x', 'y', 'opacity', 'w', 'h']

type Running = { start: number; motion: Motion; from: Tween; to: Tween }

export class Animator {
  private running = new Map<TLShapeId, Running>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private read: (id: TLShapeId) => TLShape | undefined,
    private write: (shapes: TLShape[]) => void,
  ) {}

  start(id: TLShapeId, to: Tween, motion: Motion) {
    const shape = this.read(id)
    if (!shape) return
    const now = valuesOf(shape)
    const from: Tween = {}
    for (const key of KEYS) if (to[key] !== undefined) from[key] = now[key]
    this.running.set(id, { start: Date.now(), motion, from, to })
    this.timer ??= setInterval(() => this.tick(), 16)
  }

  /** Someone grabbed it, or it's gone: leave it where it is. */
  stop(id: TLShapeId) {
    this.running.delete(id)
  }

  /** Jump every running animation to its end (Claude is leaving the board). */
  finish() {
    const done: TLShape[] = []
    for (const [id, anim] of this.running) {
      const shape = this.read(id)
      if (shape) done.push(withValues(shape, anim.to))
    }
    this.stopAll()
    if (done.length) this.write(done)
  }

  stopAll() {
    this.running.clear()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  private tick() {
    const now = Date.now()
    const frame: TLShape[] = []
    for (const [id, anim] of this.running) {
      const shape = this.read(id)
      if (!shape) {
        this.running.delete(id)
        continue
      }
      const t = Math.min(1, (now - anim.start) / anim.motion.ms)
      const e = anim.motion.ease(t)
      const values: Tween = {}
      for (const key of KEYS) {
        const from = anim.from[key]
        const to = anim.to[key]
        if (from !== undefined && to !== undefined) values[key] = from + (to - from) * e
      }
      frame.push(withValues(shape, values))
      if (t >= 1) this.running.delete(id)
    }
    try {
      if (frame.length) this.write(frame)
    } catch (err) {
      console.error('[canvas] animation step failed:', err)
      this.running.clear()
    }
    if (!this.running.size) this.stopAll()
  }
}

function valuesOf(shape: TLShape): Required<Tween> {
  const size = shape.type === 'frame' || shape.type === 'geo' ? shape.props : { w: 0, h: 0 }
  return { x: shape.x, y: shape.y, opacity: shape.opacity, w: size.w, h: size.h }
}

function withValues(shape: TLShape, v: Tween): TLShape {
  const moved = { ...shape, x: v.x ?? shape.x, y: v.y ?? shape.y, opacity: v.opacity ?? shape.opacity }
  if (v.w === undefined && v.h === undefined) return moved
  if (moved.type === 'frame') return { ...moved, props: { ...moved.props, w: v.w ?? moved.props.w, h: v.h ?? moved.props.h } }
  if (moved.type === 'geo') return { ...moved, props: { ...moved.props, w: v.w ?? moved.props.w, h: v.h ?? moved.props.h } }
  return moved
}
