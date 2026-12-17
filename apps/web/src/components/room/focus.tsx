'use client'

import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
import type { ActivityTarget } from '@openroom/shared'

/**
 * Links the whiteboard and the transcript. Hover a sticky and the words it came
 * from light up in the transcript; hover an underlined quote and its sticky
 * lights up on the board. Click to jump to the other side.
 *
 * It also tracks "follow": while nobody is panning, zooming or typing on the
 * board, the camera glides to whatever Claude just changed. Turning follow off
 * by hand keeps it off until it's turned back on.
 */
type Focus = { segmentIds: string[]; noteId?: string } | null

/** Something on the board: note ids, diagram node ids, a cluster id… and/or a region. */
export type BoardTarget = { refs?: string[]; target?: ActivityTarget }

/** What the whiteboard exposes to the rest of the page (registered on mount). */
export type BoardApi = {
  reveal: (t: BoardTarget) => void
  /** where a sticky is on screen right now (for the flying quote) */
  rectOf: (noteId: string) => DOMRect | null
}

type Ctx = {
  focus: Focus
  setFocus: (f: Focus) => void
  /**
   * scroll the transcript to a segment and flash it; with `open`, also open
   * the transcript panel and move keyboard focus to the line ("Show source")
   */
  revealSegment: (segmentId: string, opts?: { open?: boolean }) => void
  /** fly the board camera to something and flash it */
  revealOnBoard: (t: BoardTarget) => void
  boardApi: React.RefObject<BoardApi | null>
  /** call on manual panning, zooming or typing; pauses follow for a while */
  touchBoard: () => void
  following: () => boolean
  /** the Follow Claude button */
  setFollow: (on: boolean) => void
}

const FocusContext = createContext<Ctx | null>(null)

const FOLLOW_PAUSE_MS = 12_000

export function flash(el: Element | null) {
  if (!(el instanceof HTMLElement) || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  el.animate(
    [
      { backgroundColor: 'var(--claude-soft)' },
      { backgroundColor: 'var(--claude-soft)', offset: 0.35 },
      { backgroundColor: 'transparent' },
    ],
    { duration: 1400, easing: 'cubic-bezier(.2,.7,.2,1)' },
  )
}

type ProviderProps = {
  children: React.ReactNode
  showBoard: () => void
  /** open the transcript panel if `open` is true */
  showTranscript: (open: boolean) => void
}

export function FocusProvider({ children, showBoard, showTranscript }: ProviderProps) {
  const [focus, setFocus] = useState<Focus>(null)
  const lastTouch = useRef(0)
  const followOn = useRef(true)
  const boardApi = useRef<BoardApi | null>(null)

  const revealSegment = useCallback(
    (segmentId: string, { open = false } = {}) => {
      showTranscript(open)
      // two frames: the panel may only just be opening
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const el = document.querySelector<HTMLElement>(`[data-seg="${segmentId}"]`)
          el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
          if (open) el?.focus({ preventScroll: true })
          flash(el)
        }),
      )
    },
    [showTranscript],
  )

  const value = useMemo<Ctx>(
    () => ({
      focus,
      setFocus,
      revealSegment,
      revealOnBoard: target => {
        showBoard()
        boardApi.current?.reveal(target)
      },
      boardApi,
      touchBoard: () => {
        lastTouch.current = Date.now()
      },
      following: () => followOn.current && Date.now() - lastTouch.current > FOLLOW_PAUSE_MS,
      setFollow: on => {
        followOn.current = on
        if (on) lastTouch.current = 0
      },
    }),
    [focus, revealSegment, showBoard],
  )
  return <FocusContext.Provider value={value}>{children}</FocusContext.Provider>
}

export function useFocus() {
  const ctx = useContext(FocusContext)
  if (!ctx) throw new Error('useFocus outside FocusProvider')
  return ctx
}
