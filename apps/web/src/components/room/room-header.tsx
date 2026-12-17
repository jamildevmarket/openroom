'use client'

import { useState } from 'react'
import Link from 'next/link'
import {
  Check,
  ChevronDown,
  CircleStop,
  Copy,
  Download,
  Link2,
  Loader2,
  LogOut,
  PanelRight,
  PenLine,
  Radio,
  TriangleAlert,
  UserRound,
  type LucideIcon,
} from 'lucide-react'
import type { Room } from '@openroom/shared'
import { signOut } from '@/app/login/actions'
import { Logo } from '@/components/brand'
import { People } from '@/components/people'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { clock, meetingNow, toMarkdown } from '@/lib/format'
import { endMeeting } from '@/lib/use-room'
import { cn } from '@/lib/utils'

const STATUS: Record<Room['status'], { label: string; icon: LucideIcon }> = {
  joining: { label: 'Joining the call', icon: Loader2 },
  listening: { label: 'Listening', icon: Radio },
  thinking: { label: 'Thinking', icon: Loader2 },
  drawing: { label: 'Drawing', icon: PenLine },
  ended: { label: 'Meeting ended', icon: Check },
}

type HeaderProps = {
  room: Room
  /** the live updates or the whiteboard socket dropped and is reconnecting */
  reconnecting: boolean
  panelOpen: boolean
  togglePanel: () => void
  rename: () => void
}

export function RoomHeader({ room, reconnecting, panelOpen, togglePanel, rename }: HeaderProps) {
  const [copied, setCopied] = useState<'link' | 'md' | 'error' | null>(null)
  async function copy(what: 'link' | 'md') {
    try {
      await navigator.clipboard.writeText(what === 'md' ? toMarkdown(room) : location.href)
      setCopied(what)
    } catch {
      setCopied('error')
    }
    setTimeout(() => setCopied(null), 1800)
  }

  return (
    <header className="flex h-16 min-w-0 items-center gap-2 border-b bg-background px-3 sm:gap-4 sm:px-5">
      <Link href="/" className="flex items-center gap-2 rounded-lg" aria-label="openroom home">
        <Logo />
        <span className="hidden text-lg font-bold tracking-tighter xl:inline">openroom</span>
      </Link>
      <span className="hidden h-6 border-l sm:block" />
      <MeetingMenu room={room} copyNotes={() => void copy('md')} rename={rename} />
      <MeetingStatus room={room} />
      {reconnecting && (
        <Badge variant="outline" role="status" className="shrink-0 text-muted-foreground">
          <Loader2 className="animate-spin" />
          <span className="max-sm:sr-only">Reconnecting…</span>
        </Badge>
      )}
      <div className="ml-auto hidden shrink-0 sm:block">
        <People names={room.participants} />
      </div>
      <Button className="h-9 max-sm:ml-auto" onClick={() => void copy('link')} aria-label="Copy board link">
        {copied === 'link' ? <Check /> : <Link2 />}
        <span className="hidden sm:inline" aria-live="polite">
          {copied === 'link'
            ? 'Copied'
            : copied === 'md'
              ? 'Notes copied'
              : copied === 'error'
                ? 'Copy failed'
                : 'Share'}
        </span>
      </Button>
      <Button
        variant={panelOpen ? 'secondary' : 'ghost'}
        size="icon-lg"
        aria-expanded={panelOpen}
        aria-controls="conversation"
        aria-label="Toggle transcript"
        title="Toggle transcript"
        onClick={togglePanel}
      >
        <PanelRight />
      </Button>
    </header>
  )
}

/** A demo replay says whether Claude is live or a recording, so nobody mistakes one for the other. */
const replayLabel = (room: Room) => (room.agent === 'scripted' ? 'Replay · recorded Claude' : 'Replay · live Claude')

function MeetingStatus({ room }: { room: Room }) {
  const ended = room.status === 'ended'
  const joining = room.status === 'joining'
  const busy = room.status === 'thinking' || room.status === 'drawing'
  // a notice ("Claude is having trouble…", "Waiting to be let in") wins over the plain status
  const trouble = !!room.notice && !joining && !ended
  const { label, icon } = room.source === 'device' && joining ? { label: 'Waiting for audio', icon: Loader2 } : STATUS[room.status]
  const Icon = trouble ? TriangleAlert : icon
  const message = room.notice || label
  return (
    <div className="flex min-w-0 shrink items-center gap-3 text-sm text-muted-foreground">
      {!joining && (
        <span className="tabular flex items-center gap-1.5 font-mono text-xs">
          {!ended && <span className="size-2 rounded-full bg-live" />}
          {clock(meetingNow(room.segments))}
        </span>
      )}
      {room.source === 'mock' && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="secondary" className="hidden sm:inline-flex">
              {replayLabel(room)}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>
            {room.agent === 'scripted'
              ? 'A recorded meeting and a recorded Claude run: the same every time'
              : 'A recorded meeting with Claude running live: its notes, board and answers differ each run'}
          </TooltipContent>
        </Tooltip>
      )}
      <span
        role="status"
        title={message}
        className={cn(
          'flex min-w-0 items-center gap-1.5',
          busy && !trouble && 'text-claude',
          ended && 'text-success',
          trouble && 'text-foreground',
        )}
      >
        <Icon className={cn('size-4 shrink-0', Icon === Loader2 && 'animate-spin', trouble && 'text-claude')} />
        <span className="max-w-40 truncate max-md:sr-only xl:max-w-72">{message}</span>
      </span>
    </div>
  )
}

function MeetingMenu({ room, copyNotes, rename }: { room: Room; copyNotes: () => void; rename: () => void }) {
  const [ending, setEnding] = useState(false)
  function download() {
    const blob = new Blob([toMarkdown(room)], { type: 'text/markdown' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `${room.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`
    link.click()
    URL.revokeObjectURL(link.href)
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="min-w-0 shrink px-1">
            <span className="truncate text-base font-semibold tracking-tight">{room.title}</span>
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-60">
          <DropdownMenuGroup>
            <DropdownMenuLabel>Notes</DropdownMenuLabel>
            <div className="px-2 pb-2 text-sm text-muted-foreground md:hidden">
              {room.source === 'mock' && `${replayLabel(room)} · `}
              {room.notice || STATUS[room.status].label}
              <p className="wrap-anywhere">{room.participants.join(', ')}</p>
            </div>
            <DropdownMenuItem onSelect={copyNotes}>
              <Copy /> Copy as Markdown
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={download}>
              <Download /> Download .md
            </DropdownMenuItem>
            {room.meetingUrl && (
              <DropdownMenuItem asChild>
                <a href={room.meetingUrl} target="_blank" rel="noreferrer">
                  <Link2 /> Open the call
                </a>
              </DropdownMenuItem>
            )}
          </DropdownMenuGroup>
          {room.status !== 'ended' && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setEnding(true)}>
                <CircleStop /> End meeting
              </DropdownMenuItem>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem onSelect={rename}>
              <UserRound /> Change your name
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void signOut()}>
              <LogOut /> Sign out
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <EndMeeting room={room} open={ending} setOpen={setEnding} />
    </>
  )
}

/** "End meeting?": the bot leaves the call and Claude stops; the board and notes stay. */
function EndMeeting({ room, open, setOpen }: { room: Room; open: boolean; setOpen: (open: boolean) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const replay = room.source === 'mock'

  async function end() {
    setBusy(true)
    setError('')
    try {
      await endMeeting(room.id)
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Couldn’t end the meeting. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={next => {
        setOpen(next)
        if (!next) setError('')
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>End this meeting?</AlertDialogTitle>
          <AlertDialogDescription>
            {replay
              ? 'The replay stops here. The board and notes stay.'
              : room.source === 'device'
                ? 'Capturing stops and Claude stops listening. The board and notes stay.'
                : 'The bot leaves the call and Claude stops listening. The board and notes stay.'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={e => {
              // keep the dialog open until the server says it's done
              e.preventDefault()
              void end()
            }}
          >
            {busy && <Loader2 className="animate-spin" />} End meeting
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
