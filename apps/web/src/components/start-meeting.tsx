'use client'

import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { ArrowRight, FastForward, Loader2, LogOut, Mic, Play, Video } from 'lucide-react'
import { normalizeMeetUrl } from '@openroom/shared'
import { signOut } from '@/app/login/actions'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { createRoom } from '@/lib/use-room'
import { MeetingList } from './meeting-list'
import { BoardArt, Wordmark } from './brand'

type Mode = 'meet' | 'device' | 'demo' | 'fast'

export function StartMeeting() {
  return (
    <main className="min-h-dvh bg-paper px-4 pb-16 sm:px-8">
      <div className="mx-auto max-w-5xl">
        <header className="flex h-24 items-center justify-between sm:h-28">
          <Wordmark />
          <form action={signOut}>
            <Button type="submit" variant="ghost" size="sm" className="text-muted-foreground">
              <LogOut /> Sign out
            </Button>
          </form>
        </header>
        <section className="workspace-card relative isolate overflow-hidden p-6 sm:p-10 md:p-12">
          <div className="canvas-dots absolute inset-y-0 right-0 -z-10 hidden w-1/2 mask-l-from-40% lg:block" />
          <BoardArt className="absolute top-1/2 right-6 -z-10 hidden w-[36%] -translate-y-1/2 lg:block" />
          <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Start a meeting</h1>
          <p className="mt-3 max-w-md text-pretty leading-6 text-muted-foreground">
            Invite Claude to your Google Meet, or let it listen through this device with no bot in the call. It captures
            decisions, action items and diagrams on a shared whiteboard.
          </p>
          <LaunchControls />
        </section>
        <MeetingList />
      </div>
    </main>
  )
}

function LaunchControls() {
  const router = useRouter()
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState<Mode | null>(null)
  const [error, setError] = useState('')
  // a demo replays a recorded meeting; Claude either runs live on it or replays a recorded run (same board every take)
  const [recorded, setRecorded] = useState(false)

  async function start(mode: Mode) {
    if (busy) return
    // the same check the agent runs: with or without https://, exact host and code
    const meetingUrl = normalizeMeetUrl(url)
    if (mode === 'meet' && !meetingUrl) {
      setError('Paste a Google Meet link like meet.google.com/abc-defg-hij.')
      return
    }
    setBusy(mode)
    setError('')
    try {
      const room = await createRoom(
        mode === 'meet'
          ? { source: 'recall', meetingUrl: meetingUrl ?? undefined, title: 'Team meeting' }
          : mode === 'device'
            ? // a Meet link is optional here: kept for "Open the call"
              { source: 'device', meetingUrl: meetingUrl ?? undefined, title: 'Team meeting' }
            : {
              source: 'mock',
              title: 'Mobile checkout launch',
              speed: mode === 'fast' ? 3 : 1,
              agent: recorded ? 'scripted' : 'live',
            },
      )
      router.push(room.url)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(null)
    }
  }

  return (
    <form
      className="mt-7 max-w-lg"
      onSubmit={event => {
        event.preventDefault()
        void start('meet')
      }}
    >
      <FieldGroup className="gap-3">
        <Field data-invalid={!!error}>
          <div className="flex flex-col gap-2 sm:flex-row">
            <InputGroup className="h-12">
              <InputGroupAddon>
                <Video className="size-5" />
              </InputGroupAddon>
              <InputGroupInput
                name="meeting"
                inputMode="url"
                aria-label="Google Meet link"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={!!error}
                placeholder="meet.google.com/abc-defg-hij"
                value={url}
                onChange={event => {
                  setUrl(event.target.value)
                  setError('')
                }}
              />
            </InputGroup>
            <Button type="submit" size="lg" className="h-12 px-5" disabled={!!busy}>
              {busy === 'meet' && <Loader2 className="animate-spin" />} Join call <ArrowRight data-icon="inline-end" />
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-sm">
              {error}
            </p>
          )}
        </Field>
        <div className="-ml-2 flex flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            disabled={!!busy}
            title="No bot joins: the board captures your microphone and the meeting tab's sound"
            onClick={() => void start('device')}
          >
            {busy === 'device' ? <Loader2 className="animate-spin" /> : <Mic data-icon="inline-start" />} Start without a bot
          </Button>
          <span className="h-4 border-l" />
          <Button type="button" variant="ghost" disabled={!!busy} onClick={() => void start('demo')}>
            {busy === 'demo' ? <Loader2 className="animate-spin" /> : <Play data-icon="inline-start" />} Replay a demo
          </Button>
          <span className="h-4 border-l" />
          <Button type="button" variant="ghost" disabled={!!busy} onClick={() => void start('fast')}>
            {busy === 'fast' ? <Loader2 className="animate-spin" /> : <FastForward data-icon="inline-start" />} 3× speed
          </Button>
          <span className="h-4 border-l" />
          <fieldset aria-label="Claude in the demo" className="flex min-w-0 items-center gap-1 pl-2 text-sm text-muted-foreground">
            Claude
            <Button
              type="button"
              size="sm"
              variant={recorded ? 'ghost' : 'secondary'}
              aria-pressed={!recorded}
              title="Claude takes notes, draws and answers for real: a little different every run"
              onClick={() => setRecorded(false)}
            >
              Live
            </Button>
            <Button
              type="button"
              size="sm"
              variant={recorded ? 'secondary' : 'ghost'}
              aria-pressed={recorded}
              title="A recorded Claude run: the same board every take, no model calls"
              onClick={() => setRecorded(true)}
            >
              Recorded
            </Button>
          </fieldset>
        </div>
      </FieldGroup>
    </form>
  )
}
