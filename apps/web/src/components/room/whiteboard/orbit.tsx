'use client'

import { useEffect, useRef } from 'react'
import { cn } from '@/lib/utils'

/** Points on a sphere, ring by ring (latitude), denser at the equator. */
const POINTS = (() => {
  const pts: [number, number, number][] = []
  const rings = 9
  for (let i = 1; i < rings; i++) {
    const lat = -Math.PI / 2 + (i / rings) * Math.PI
    const r = Math.cos(lat)
    const n = Math.max(6, Math.round(22 * r))
    for (let j = 0; j < n; j++) {
      const lon = (j / n) * Math.PI * 2 + i * 0.35
      pts.push([r * Math.cos(lon), Math.sin(lat), r * Math.sin(lon)])
    }
  }
  return pts
})()

/**
 * Claude's mark on the board: a sphere of dots that turns slowly at rest and
 * spins and breathes while Claude is thinking or drawing. Drawn on a canvas in
 * the current text colour.
 */
export function Orbit({ active, size = 22, className }: { active: boolean; size?: number; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const activeRef = useRef(active)
  activeRef.current = active

  useEffect(() => {
    const el = canvas.current
    const ctx = el?.getContext('2d')
    if (!el || !ctx) return
    const dpr = window.devicePixelRatio || 1
    el.width = size * dpr
    el.height = size * dpr
    ctx.scale(dpr, dpr)
    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    const color = getComputedStyle(el).color

    let raf = 0
    let angle = 0
    let speed = 0.4
    let energy = 0
    let last = performance.now()

    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000)
      last = now
      const on = activeRef.current
      // ease between the resting and working states
      speed += ((on ? 2.6 : 0.4) - speed) * Math.min(1, dt * 4)
      energy += ((on ? 1 : 0) - energy) * Math.min(1, dt * 4)
      angle += speed * dt

      const c = size / 2
      const breathe = 1 + energy * 0.06 * Math.sin(now / 260)
      const R = (size / 2 - 1.5) * breathe
      const tilt = 0.45
      const cosA = Math.cos(angle)
      const sinA = Math.sin(angle)
      const cosT = Math.cos(tilt)
      const sinT = Math.sin(tilt)

      ctx.clearRect(0, 0, size, size)
      ctx.fillStyle = color
      for (const [x0, y0, z0] of POINTS) {
        // spin around the vertical axis, then tilt towards the viewer
        const x = x0 * cosA + z0 * sinA
        const z1 = -x0 * sinA + z0 * cosA
        const y = y0 * cosT - z1 * sinT
        const z = y0 * sinT + z1 * cosT
        const depth = (z + 1) / 2 // 0 back, 1 front
        ctx.globalAlpha = 0.2 + depth * (0.6 + energy * 0.2)
        const dot = (size / 36) * (0.6 + depth * 0.7)
        ctx.beginPath()
        ctx.arc(c + x * R, c + y * R, dot, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
      if (!still) raf = requestAnimationFrame(draw)
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [size])

  return <canvas ref={canvas} aria-hidden className={cn('shrink-0', className)} style={{ width: size, height: size }} />
}
