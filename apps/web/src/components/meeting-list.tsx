'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { Clock3, PanelsTopLeft, Search, Trash2 } from 'lucide-react'
import type { RoomSummary } from '@openroom/shared'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { AGENT_URL, signInAgain } from '@/lib/use-room'
import { duration } from '@/lib/format'
import { People } from './people'

export function MeetingList() {
  const [meetings, setMeetings] = useState<RoomSummary[] | null>(null)
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(`${AGENT_URL}/rooms`, { signal: controller.signal })
        // signed out (the session expired): sign in and come back
        if (response.status === 401) return signInAgain()
        if (!response.ok) throw new Error()
        setMeetings(await response.json())
      } catch {
        if (!controller.signal.aborted) setError('Couldn’t load your meetings. Refresh to try again.')
      }
    }
    void load()
    return () => controller.abort()
  }, [])

  async function remove(id: string) {
    setError('')
    try {
      const response = await fetch(`${AGENT_URL}/rooms/${id}`, { method: 'DELETE' })
      if (response.status === 401) return signInAgain()
      if (!response.ok) throw new Error()
      setMeetings(rows => rows?.filter(row => row.id !== id) ?? null)
    } catch {
      setError('Couldn’t delete this meeting. Try again.')
    }
  }

  const term = query.trim().toLowerCase()
  const filtered =
    meetings?.filter(m => [m.title, ...m.topics, ...m.participants].some(text => text.toLowerCase().includes(term))) ??
    []

  return (
    <section className="mt-10">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-3 text-xl font-semibold tracking-tight">
          Recent meetings {meetings && meetings.length > 0 && <Badge variant="secondary">{meetings.length}</Badge>}
        </h2>
        {!!meetings?.length && (
          <InputGroup className="h-9 w-full sm:w-60">
            <InputGroupAddon>
              <Search className="size-4" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              aria-label="Search meetings"
              placeholder="Search meetings…"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
          </InputGroup>
        )}
      </div>
      {error && (
        <p role="alert" className="mb-4 text-sm text-destructive">
          {error}
        </p>
      )}
      {!meetings && !error && <Skeleton className="h-44" aria-label="Loading meetings…" />}
      {meetings &&
        (filtered.length ? (
          <ul className="workspace-card divide-y overflow-hidden">
            {filtered.map(m => (
              <MeetingRow key={m.id} meeting={m} onDelete={() => void remove(m.id)} />
            ))}
          </ul>
        ) : (
          <Empty className="border bg-background">
            <EmptyHeader>
              <EmptyTitle>{meetings.length ? 'No matching meetings' : 'Your first board will appear here'}</EmptyTitle>
              <EmptyDescription>
                {meetings.length
                  ? 'Search by title, topic or participant.'
                  : 'Paste a Meet link above, admit openroom to the call and share the board. Claude draws as you talk.'}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ))}
    </section>
  )
}

function MeetingRow({ meeting: m, onDelete }: { meeting: RoomSummary; onDelete: () => void }) {
  const [confirm, setConfirm] = useState(false)
  const live = m.status !== 'ended'
  const title = m.title === 'Team meeting' && m.topics[0] ? m.topics[0] : m.title
  const counts: string[] = []
  if (m.decisions) counts.push(`${m.decisions} decision${m.decisions === 1 ? '' : 's'}`)
  if (m.actions) counts.push(`${m.actions} action${m.actions === 1 ? '' : 's'}`)
  if (!counts.length) counts.push(`${m.notes} note${m.notes === 1 ? '' : 's'}`)
  const topic = m.topics.find(name => name !== title)

  return (
    <li className="relative hover:bg-paper">
      <Link
        href={`/r/${m.id}`}
        className="flex items-center gap-5 py-5 pr-16 pl-4 focus-visible:ring-2 focus-visible:ring-inset sm:pl-6"
      >
        <span className="hidden size-11 shrink-0 place-items-center rounded-xl bg-secondary text-primary sm:grid">
          <PanelsTopLeft className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-semibold tracking-tight">{title}</span>
            {live && (
              <Badge variant="secondary">
                <span className="size-1.5 rounded-full bg-live" />
                Live
              </Badge>
            )}
            {m.source === 'mock' && <Badge variant="outline">Demo</Badge>}
            {m.source === 'device' && <Badge variant="outline">No bot</Badge>}
          </div>
          <p className="mt-1 truncate text-sm text-muted-foreground" title={m.topics.join(' · ')}>
            {counts.join(' · ')}
            {topic && ` · ${topic}`}
          </p>
          <span className="text-xs text-muted-foreground sm:hidden">
            {when(m.createdAt)} · {duration(m.durationMs)}
          </span>
        </div>
        <div className="hidden items-center gap-2 text-sm text-muted-foreground md:flex">
          <People names={m.participants} />
          {!!m.participants.length && (
            <span>
              {m.participants.length} {m.participants.length === 1 ? 'person' : 'people'}
            </span>
          )}
        </div>
        <div className="hidden w-36 flex-col items-end gap-1 text-sm text-muted-foreground sm:flex">
          <span>{when(m.createdAt)}</span>
          <span className="tabular flex items-center gap-1.5 text-xs">
            <Clock3 className="size-3.5" />
            {duration(m.durationMs)}
          </span>
        </div>
      </Link>
      {!live && (
        <Button
          variant={confirm ? 'destructive' : 'ghost'}
          size={confirm ? 'xs' : 'icon-sm'}
          className="absolute top-1/2 right-2 -translate-y-1/2"
          aria-label={confirm ? 'Confirm deletion' : 'Delete meeting'}
          onClick={() => (confirm ? onDelete() : setConfirm(true))}
          onBlur={() => setConfirm(false)}
        >
          {confirm ? 'Delete' : <Trash2 className="text-muted-foreground" />}
        </Button>
      )}
    </li>
  )
}

function when(ms: number) {
  const d = new Date(ms)
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const diff = Math.round((day(new Date()) - day(d)) / 86_400_000)
  if (diff === 0) return `Today, ${time}`
  if (diff === 1) return `Yesterday, ${time}`
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(diff > 300 ? { year: 'numeric' } : {}) })
}
