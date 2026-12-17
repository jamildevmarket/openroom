import { cn } from '@/lib/utils'

/**
 * While Claude thinks or draws, soft coloured lights drift around the edge of
 * the board (two blurred layers turning opposite ways), fading in and out.
 * CSS in globals.css.
 */
export function BoardGlow({ active }: { active: boolean }) {
  return (
    <div
      aria-hidden
      className={cn('board-glow pointer-events-none absolute inset-0 z-[5] overflow-hidden', active && 'is-on')}
    >
      <div className="board-glow-light a">
        <div className="board-glow-band" />
      </div>
      <div className="board-glow-light b">
        <div className="board-glow-band" />
      </div>
    </div>
  )
}
