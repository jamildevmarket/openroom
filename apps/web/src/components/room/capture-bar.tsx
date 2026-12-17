'use client'

import { useEffect, useRef, useState } from 'react'
import { Loader2, Mic, MonitorSpeaker, Square, TriangleAlert, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { canCaptureTab, MeetingCapture, type CaptureLayout, type CaptureState } from '@/lib/capture'

/**
 * A meeting without a bot: this strip under the header captures the audio on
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

  return (
    <section
      aria-label="Capture audio"
      className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-paper px-3 py-2 text-sm sm:px-5"
    >
      {running ? (
        <Running state={state} layout={layout} capture={capture.current} onStop={stop} />
      ) : (
        <>
          {state?.kind === 'stopped' && state.reason !== 'Stopped.' ? (
            <span role="alert" className="flex min-w-0 items-center gap-1.5">
              <TriangleAlert className="size-4 shrink-0 text-claude" />
              <span className="min-w-0">{state.reason}</span>
            </span>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
              <Mic className="size-4 shrink-0" />
              No bot in this call. Claude listens through this device.
            </span>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {tabOk && (
              <fieldset aria-label="What to capture" className="flex items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant={layout === 'split' ? 'secondary' : 'ghost'}
                  aria-pressed={layout === 'split'}
                  title="Your microphone, and the sound of the meeting’s tab (Google Meet, Zoom or Teams in the browser)"
                  onClick={() => setLayout('split')}
                >
                  <MonitorSpeaker /> Meeting tab + mic
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={layout === 'mic' ? 'secondary' : 'ghost'}
                  aria-pressed={layout === 'mic'}
                  title="The microphone only: everyone is in the room with this device"
                  onClick={() => setLayout('mic')}
                >
                  <Users /> In the room
                </Button>
              </fieldset>
            )}
            {state?.kind === 'stopped' && state.busyBy ? (
              <Button size="sm" onClick={() => start(true)}>
                Take over
              </Button>
            ) : (
              <Button size="sm" onClick={() => start()}>
                <Mic /> Start capturing
              </Button>
            )}
          </div>
          <p className="w-full text-xs text-muted-foreground">
            {tabOk && layout === 'split'
              ? 'Pick the meeting’s tab in the next window and turn on “Also share tab audio”. Headphones keep your speakers out of the microphone. '
              : ''}
            Tell everyone in the meeting that it’s being transcribed.
          </p>
        </>
      )}
    </section>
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
      <span role="status" className="flex items-center gap-1.5 font-medium">
        {live ? <span className="size-2 rounded-full bg-live" /> : <Loader2 className="size-4 animate-spin" />}
        {label}
      </span>
      <Meters capture={capture} labels={layout === 'split' && canCaptureTab() ? ['You', 'Meeting'] : ['Microphone']} />
      <Button size="sm" variant="outline" className="ml-auto" onClick={onStop}>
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
          <span className="relative h-1.5 w-14 overflow-hidden rounded-full bg-muted">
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
