'use client'

import { type ReactNode, useState } from 'react'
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
import { clock, meetingNow, toMarkdown } from '@/lib/format'
import { endMeeting } from '@/lib/use-room'
import { cn } from '@/lib/utils'
import { Hint } from './hint'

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
  /** the Board / Notes switch */
  views: ReactNode
  /** capture controls, when this device captures the audio (no bot in the call) */
  capture?: ReactNode
}

export function RoomHeader({ room, reconnecting, panelOpen, togglePanel, rename, views, capture }: HeaderProps) {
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
    <header className="flex h-14 min-w-0 shrink-0 items-center gap-2 border-b bg-background px-2 sm:gap-3 sm:px-4">
      <MeetingMenu room={room} copyNotes={() => void copy('md')} rename={rename} />
      <MeetingStatus room={room} />
      {reconnecting && <Hint icon={Loader2} label="Reconnecting…" role="status" iconClassName="animate-spin" />}
      <span className="h-6 border-l" />
      {views}
      <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
        {capture}
        <div className="hidden lg:block">
          <People names={room.participants} />
        </div>
      </div>
      <Button className="h-9" onClick={() => void copy('link')} aria-label="Copy board link">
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
        aria-label="Toggle side panel"
        title="Transcript, agenda and outcomes"
        onClick={togglePanel}
      >
        <PanelRight />
      </Button>
    </header>
  )
}

function MeetingStatus({ room }: { room: Room }) {
  const ended = room.status === 'ended'
  const joining = room.status === 'joining'
  const busy = room.status === 'thinking' || room.status === 'drawing'
  // a notice ("Claude is having trouble…", "Waiting to be let in") wins over the plain status
  const trouble = !!room.notice && !joining && !ended
  const { label, icon } =
    room.source === 'device' && joining ? { label: 'Waiting for audio', icon: Loader2 } : STATUS[room.status]
  const Icon = trouble ? TriangleAlert : icon
  const message = room.notice || label
  return (
    <div className="flex shrink-0 items-center gap-1 text-sm text-muted-foreground">
      {!joining && (
        <span className="tabular flex items-center gap-1.5 px-1 font-mono text-xs">
          {!ended && <span className="size-2 rounded-full bg-live" />}
          {clock(meetingNow(room.segments))}
        </span>
      )}
      <Hint
        icon={Icon}
        label={message}
        role="status"
        className={cn(busy && !trouble && 'text-claude', ended && 'text-success', trouble && 'text-claude')}
        iconClassName={cn(Icon === Loader2 && 'animate-spin')}
      />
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
            {room.participants.length > 0 && (
              <p className="wrap-anywhere px-2 pb-2 text-sm text-muted-foreground lg:hidden">
                {room.participants.join(', ')}
              </p>
            )}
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
            {room.source === 'device'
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
