'use client'

import { useEffect, useRef, useState } from 'react'
import { Info, Loader2, Mic, MonitorSpeaker, Square, TriangleAlert, Users, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { Hint } from './hint'
import { canCaptureTab, MeetingCapture, type CaptureLayout, type CaptureState } from '@/lib/capture'

/**
 * A meeting without a bot: these header controls capture the audio on
 * this device (lib/capture.ts). Anyone on the board can start it; one device
 * captures at a time, and another can take over.
 */
export function CaptureBar({ roomId, name }: { roomId: string; name: string }) {
  const [layout, setLayout] = useState<CaptureLayout>('split')
  const [state, setState] = useState<CaptureState | null>(null)
  const capture = useRef<MeetingCapture | null>(null)
  const tabOk = canCaptureTab()
  const running = state && state.kind !== 'stopped'

  // stop on leaving the page; ask first if it would cut the transcript off
  useEffect(() => () => capture.current?.stop(), [])
  useEffect(() => {
    if (!running) return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [running])

  function start(takeover = false) {
    capture.current?.stop()
    const chosen = tabOk ? layout : 'mic'
    const c = new MeetingCapture({ roomId, name, layout: chosen, takeover }, next => {
      if (capture.current === c) setState(next)
    })
    capture.current = c
    void c.start()
  }

  function stop() {
    capture.current?.stop()
    capture.current = null
    setState(null)
  }

  const hint = (
    <>
      No bot in this call. Claude listens through this device.
      {tabOk && layout === 'split' && (
        <span className="mt-1 block">
          Pick the meeting’s tab in the next window and turn on “Also share tab audio”. Headphones keep your speakers
          out of the microphone.
        </span>
      )}
      <span className="mt-1 block">Tell everyone in the meeting that it’s being transcribed.</span>
    </>
  )

  return (
    <section aria-label="Capture audio" className="flex shrink-0 items-center gap-1.5">
      {running ? (
        <Running state={state} layout={layout} capture={capture.current} onStop={stop} />
      ) : (
        <>
          {state?.kind === 'stopped' && state.reason !== 'Stopped.' ? (
            <Hint icon={TriangleAlert} label={state.reason} role="alert" iconClassName="text-claude" />
          ) : (
            <Hint icon={Info} label="How capturing works">
              {hint}
            </Hint>
          )}
          {tabOk && (
            <fieldset aria-label="What to capture" className="flex items-center rounded-lg bg-muted p-0.5">
              <LayoutButton
                active={layout === 'split'}
                icon={MonitorSpeaker}
                label="Meeting tab + mic"
                detail="Your microphone, and the sound of the meeting’s tab (Google Meet, Zoom or Teams in the browser)"
                onClick={() => setLayout('split')}
              />
              <LayoutButton
                active={layout === 'mic'}
                icon={Users}
                label="In the room"
                detail="The microphone only: everyone is in the room with this device"
                onClick={() => setLayout('mic')}
              />
            </fieldset>
          )}
          {state?.kind === 'stopped' && state.busyBy ? (
            <Button size="sm" onClick={() => start(true)}>
              Take over
            </Button>
          ) : (
            <Button size="sm" onClick={() => start()} aria-label="Start capturing">
              <Mic /> <span className="max-lg:hidden">Start capturing</span>
            </Button>
          )}
        </>
      )}
    </section>
  )
}

function LayoutButton({
  active,
  icon: Icon,
  label,
  detail,
  onClick,
}: {
  active: boolean
  icon: LucideIcon
  label: string
  detail: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-pressed={active}
          aria-label={label}
          onClick={onClick}
          className={cn(
            'inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_svg]:size-4',
            active && 'bg-background text-foreground shadow-sm',
          )}
        >
          <Icon />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="block max-w-xs">
        <span className="font-medium">{label}</span>
        <span className="mt-0.5 block opacity-80">{detail}</span>
      </TooltipContent>
    </Tooltip>
  )
}

function Running({
  state,
  layout,
  capture,
  onStop,
}: {
  state: CaptureState
  layout: CaptureLayout
  capture: MeetingCapture | null
  onStop: () => void
}) {
  const live = state.kind === 'live'
  const label = state.kind === 'starting' ? 'Starting…' : state.kind === 'connecting' ? 'Connecting…' : 'Capturing'
  return (
    <>
      <span role="status" title={label} className="flex items-center gap-1.5 text-sm font-medium">
        {live ? <span className="size-2 rounded-full bg-live" /> : <Loader2 className="size-4 animate-spin" />}
        <span className="max-xl:sr-only">{label}</span>
      </span>
      <span className="max-md:hidden">
        <Meters capture={capture} labels={layout === 'split' && canCaptureTab() ? ['You', 'Meeting'] : ['Mic']} />
      </span>
      <Button size="sm" variant="outline" onClick={onStop}>
        <Square /> Stop
      </Button>
    </>
  )
}

/** One small level meter per channel, moved straight from the audio graph (no React renders). */
function Meters({ capture, labels }: { capture: MeetingCapture | null; labels: string[] }) {
  const bars = useRef<(HTMLSpanElement | null)[]>([])
  useEffect(() => {
    let frame = 0
    const tick = () => {
      const levels = capture?.levels() ?? []
      bars.current.forEach((bar, i) => {
        if (bar) bar.style.transform = `scaleX(${levels[i] ?? 0})`
      })
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [capture])
  return (
    <div className="flex items-center gap-3 text-xs text-muted-foreground" aria-hidden>
      {labels.map((label, i) => (
        <span key={label} className="flex items-center gap-1.5">
          {label}
          <span className="relative h-1.5 w-10 overflow-hidden rounded-full bg-muted">
            <span
              ref={el => {
                bars.current[i] = el
              }}
              className="absolute inset-0 origin-left scale-x-0 rounded-full bg-success transition-transform duration-75"
            />
          </span>
        </span>
      ))}
    </div>
  )
}
