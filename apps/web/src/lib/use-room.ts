'use client'

import { useEffect, useReducer, useState } from 'react'
import type { z } from 'zod'
import type { CreateRoomBody, Room, RoomEvent } from '@openroom/shared'

// same origin: next.config.ts forwards /api/rooms to the agent server
export const AGENT_URL = '/api'

/** One event from the agent's stream applied to the room this tab shows (`null` until the snapshot, and once deleted). */
export function reduceRoom(room: Room | null, event: RoomEvent): Room | null {
  if (event.type === 'snapshot') return event.room
  if (event.type === 'deleted' || !room) return null
  switch (event.type) {
    case 'segment': {
      const segments = room.segments.filter(s => s.id !== event.segment.id)
      if (!event.segment.final && !event.segment.text) return { ...room, segments } // an emptied live draft
      const at = segments.findIndex(s => s.startMs > event.segment.startMs)
      if (at === -1) segments.push(event.segment)
      else segments.splice(at, 0, event.segment)
      return { ...room, segments }
    }
    case 'note': {
      const i = room.notes.findIndex(n => n.id === event.note.id)
      const notes = i === -1 ? [...room.notes, event.note] : room.notes.map(n => (n.id === event.note.id ? event.note : n))
      return { ...room, notes }
    }
    case 'board':
      return { ...room, board: event.board }
    case 'activity':
      return { ...room, activity: [...room.activity, event.activity] }
    case 'status':
      return { ...room, status: event.status }
    case 'notice':
      return { ...room, notice: event.notice }
    case 'participants':
      return { ...room, participants: event.participants }
    case 'summary':
      return { ...room, summary: event.summary }
  }
}

/** Send this tab to the sign-in page, coming back here afterwards. */
export function signInAgain() {
  location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`)
}

/**
 * Live room state from the agent server (Server-Sent Events).
 *
 * The browser reconnects a dropped stream on its own; `online` is false
 * meanwhile. When the server refuses the stream for good, one plain request
 * says why: signed out (go to sign-in), no such room (`gone: 'missing'`), or
 * anything else (try again, waiting longer each time). A room deleted while
 * open sends `deleted` (`gone: 'deleted'`).
 */
export function useRoom(roomId: string) {
  const [room, dispatch] = useReducer(reduceRoom, null)
  const [online, setOnline] = useState(true)
  const [gone, setGone] = useState<'missing' | 'deleted' | null>(null)

  useEffect(() => {
    let source: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    let stopped = false

    const connect = () => {
      source = new EventSource(`${AGENT_URL}/rooms/${roomId}/events`)
      source.onopen = () => {
        attempt = 0
        setOnline(true)
      }
      source.onmessage = e => {
        const event: RoomEvent = JSON.parse(e.data)
        dispatch(event)
        if (event.type === 'deleted') {
          stopped = true
          source?.close()
          setGone('deleted')
        }
      }
      source.onerror = () => {
        if (stopped) return
        setOnline(false)
        if (source?.readyState === EventSource.CLOSED) void why()
      }
    }

    const why = async () => {
      source?.close()
      const status = await fetch(`${AGENT_URL}/rooms/${roomId}`).then(
        r => r.status,
        () => 0,
      )
      if (stopped) return
      if (status === 401) return signInAgain()
      if (status === 404) {
        stopped = true
        return setGone('missing')
      }
      retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** attempt++))
    }

    connect()
    return () => {
      stopped = true
      clearTimeout(retry)
      source?.close()
    }
  }, [roomId])

  return { room, online, gone }
}

/** Turn a failed request into one short sentence someone can act on. */
async function failure(res: Response, fallback: string) {
  const body = await res.json().catch(() => ({}))
  if (res.status === 401) {
    signInAgain()
    return new Error('Your session expired. Sign in again.')
  }
  // the agent answers { error: 'sentence' }, or zod's issues for a bad request
  const said = typeof body.error === 'string' ? body.error : body.error?.[0]?.message
  return new Error(typeof said === 'string' && said ? said : fallback)
}

async function post(path: string, body?: unknown) {
  try {
    return await fetch(`${AGENT_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new Error('Couldn’t reach the server. Check your connection.')
  }
}

type Ask = { text: string; from?: string; selection?: string[] }

/** Ask Claude. `selection` is the text of what the person selected on the board ("about this"). */
export async function askClaude(roomId: string, ask: Ask) {
  const res = await post(`/rooms/${roomId}/ask`, { ...ask, from: ask.from || undefined })
  if (res.status === 400) throw new Error('That’s too long to send. Shorten it and try again.')
  if (!res.ok) throw await failure(res, 'Couldn’t send. Try again.')
}

/** End a live meeting: the bot leaves the call and the board stays as it is. */
export async function endMeeting(roomId: string) {
  const res = await post(`/rooms/${roomId}/end`)
  if (!res.ok) throw await failure(res, 'Couldn’t end the meeting. Try again.')
}

/** Write a finished meeting's summary again; the new one streams in when it's done. */
export async function rewriteSummary(roomId: string) {
  const res = await post(`/rooms/${roomId}/summary`)
  if (!res.ok) throw await failure(res, 'Couldn’t start the rewrite. Try again.')
}

export async function createRoom(body: z.input<typeof CreateRoomBody>): Promise<{ id: string; url: string }> {
  const res = await post('/rooms', body)
  if (!res.ok) throw await failure(res, `Couldn’t start (${res.status}). Try again.`)
  return res.json()
}
