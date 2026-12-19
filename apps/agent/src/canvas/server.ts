import type { IncomingMessage } from 'node:http'
import {
  InMemorySyncStorage,
  TLSocketRoom,
  TLSyncErrorCloseEventCode,
  TLSyncErrorCloseEventReason,
  type RoomSnapshot,
} from '@tldraw/sync-core'
import type { TLRecord } from '@tldraw/tlschema'
import { WebSocketServer, type WebSocket } from 'ws'
import { z } from 'zod'
import { readCookie, SESSION_COOKIE, verifySession } from '@openroom/shared'
import { authRequired, env } from '../env.ts'
import { log } from '../log.ts'
import { attachAudio } from '../meeting/device.ts'
import type { Persist } from '../room/persist.ts'
import { rooms } from '../room/store.ts'
import { ClaudeOnCanvas, schema } from './claude.ts'

/**
 * The shared whiteboard: one tldraw sync room per meeting, served over
 * WebSocket at ws://<host>:4112/connect/<roomId> (browsers reach it through the
 * web app's /sync path). The same server takes a capturing browser's audio at
 * /audio/<roomId> (meeting/device.ts). Every browser joins it with useSync, and so does
 * Claude (in-process), so everyone edits one canvas.
 *
 * Each document is saved to disk as it changes (room/persist.ts) and loaded
 * again when someone opens an old meeting, with what people drew or moved.
 * A finished meeting's canvas leaves memory when the last person leaves it.
 *
 * A socket that can't join is closed with tldraw's terminal error code (4099),
 * so the browser shows "signed out" or "not found" instead of retrying forever.
 */

type Canvas = {
  socketRoom: TLSocketRoom<TLRecord>
  sockets: Set<WebSocket>
  claude?: ClaudeOnCanvas
  off: () => void
}

/** What we check in a saved canvas before handing it to tldraw (which checks every record itself). */
const SavedCanvas = z.looseObject({
  documents: z.array(z.looseObject({ state: z.looseObject({ id: z.string(), typeName: z.string() }), lastChangedClock: z.number() })),
  /** the room's rev when this was written (see Room.rev) */
  roomRev: z.number().optional(),
})

/** Browser messages arrive in chunks of at most 1 MB (tldraw's client limit); allow some headroom. */
const MAX_MESSAGE_BYTES = 2 * 1024 * 1024

type State = {
  wss: WebSocketServer
  canvases: Map<string, Canvas>
  persist: Persist
  listening: boolean
  /** swapped on every load of this module, so a dev reload's sockets see the new rooms */
  handle: (ws: WebSocket, req: IncomingMessage) => Promise<void>
}

// survives Mastra's dev reloads (the port can only be bound once)
const g = globalThis as typeof globalThis & { __openroomCanvas?: State }

const state = () => {
  if (!g.__openroomCanvas) throw new Error('startCanvasServer() has not run')
  return g.__openroomCanvas
}

/** Close with tldraw's terminal code, so the client shows the reason instead of retrying. */
function reject(ws: WebSocket, reason: string) {
  ws.resume() // a paused socket never reads the client's close reply
  ws.close(TLSyncErrorCloseEventCode, reason)
}

async function handleConnection(ws: WebSocket, req: IncomingMessage) {
  // hold the client's first messages until we know where they go
  ws.pause()
  // with a team password, only signed-in browsers may join (the web app forwards their cookie)
  if (authRequired()) {
    const ok = await verifySession(readCookie(req.headers.cookie, SESSION_COOKIE), env.SESSION_SECRET ?? '')
    if (!ok) return reject(ws, TLSyncErrorCloseEventReason.NOT_AUTHENTICATED)
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  // a browser capturing a meeting's audio (meeting/device.ts)
  const audioRoom = url.pathname.match(/^\/audio\/([\w-]+)$/)?.[1]
  if (audioRoom) return attachAudio(ws, req, audioRoom)
  const roomId = url.pathname.match(/^\/connect\/([\w-]+)$/)?.[1]
  const sessionId = url.searchParams.get('sessionId')
  // a saved meeting's board opens on first visit
  const canvas = roomId && rooms.get(roomId) ? openCanvas(roomId) : undefined
  if (!canvas || !sessionId) return reject(ws, TLSyncErrorCloseEventReason.NOT_FOUND)
  canvas.sockets.add(ws)
  ws.on('close', () => canvas.sockets.delete(ws))
  canvas.socketRoom.handleSocketConnect({ sessionId, socket: ws })
  ws.resume()
}

export function startCanvasServer(persist: Persist) {
  if (g.__openroomCanvas) {
    g.__openroomCanvas.handle = handleConnection
    g.__openroomCanvas.persist = persist
    return
  }
  const wss = new WebSocketServer({ port: env.SYNC_PORT, maxPayload: MAX_MESSAGE_BYTES })
  const s: State = { wss, canvases: new Map(), persist, listening: false, handle: handleConnection }
  g.__openroomCanvas = s
  wss.on('connection', (ws, req) => void s.handle(ws, req).catch(err => console.error('[canvas] connection failed:', err)))
  wss.on('listening', () => {
    s.listening = true
    console.log(`[canvas] tldraw sync on ws://localhost:${env.SYNC_PORT}`)
  })
  wss.on('error', err => {
    s.listening = false
    console.error('[canvas] sync server error:', err)
  })
}

/** For /ready: is the sync socket accepting connections? */
export const syncListening = () => Boolean(g.__openroomCanvas?.listening)

/**
 * Open the meeting's canvas (from disk if it was saved) and, while the meeting
 * is live, put Claude on it; it redraws as the room changes. A finished
 * meeting's saved board opens as people left it, without Claude.
 */
export function openCanvas(roomId: string) {
  const { canvases, persist } = state()
  const existing = canvases.get(roomId)
  if (existing) return existing

  const loaded = persist.load('canvas', roomId, SavedCanvas)
  const saved = loaded.ok ? (loaded.value as unknown as RoomSnapshot & { roomRev?: number }) : undefined
  const room = rooms.get(roomId)
  if (saved && room && (saved.roomRev ?? 0) < room.rev) {
    // saved apart a second or so: Claude redraws from the room, people's edits are kept
    log(roomId, 'canvas', { event: 'canvas older than room', canvasRev: saved.roomRev ?? 0, roomRev: room.rev })
  }

  const storage: InMemorySyncStorage<TLRecord> = new InMemorySyncStorage<TLRecord>({
    snapshot: saved,
    // (a deleted meeting's canvas fires one last change as it closes: don't write it back)
    onChange: (): void =>
      persist.saveSoon('canvas', roomId, () => {
        const now = rooms.get(roomId)
        return now ? { ...storage.getSnapshot(), roomRev: now.rev } : undefined
      }),
  })
  const canvas: Canvas = { socketRoom: undefined!, sockets: new Set(), off: () => {} }
  canvas.socketRoom = new TLSocketRoom<TLRecord>({
    schema,
    storage,
    // a finished meeting's board leaves memory when the last person leaves (it reopens from disk)
    onSessionRemoved: (_, { numSessionsRemaining }) => {
      if (numSessionsRemaining === 0 && !canvas.claude && rooms.get(roomId)?.status === 'ended') void evict(roomId)
    },
  })
  canvases.set(roomId, canvas)
  if (saved && room?.status === 'ended') return canvas

  const claude = new ClaudeOnCanvas(canvas.socketRoom)
  canvas.claude = claude
  claude.onConnectionChange(connection => {
    log(roomId, 'canvas', { event: 'claude connection', connection })
    if (connection === 'failed' && rooms.get(roomId)?.status !== 'ended') {
      rooms.setNotice(roomId, 'Claude lost its connection to the whiteboard · the notes and transcript still update')
    }
  })

  // coalesce bursts of room events into one redraw
  let queued = false
  const redraw = () => {
    if (queued) return
    queued = true
    setTimeout(() => {
      queued = false
      const now = rooms.get(roomId)
      if (now && canvas.claude) canvas.claude.render(now)
    }, 0)
  }
  canvas.off = rooms.subscribe(roomId, event => {
    if (event.type === 'status') {
      claude.setStatus(event.status)
      // the agenda stops marking a topic as "now" once the meeting has ended
      if (event.status === 'ended') redraw()
    } else if (event.type === 'board') redraw()
  })
  redraw()
  // an old meeting without a saved board: Claude draws it once, then leaves
  if (room?.status === 'ended') setTimeout(() => retireClaude(roomId), 5_000)
  return canvas
}

/** The meeting ended: Claude leaves the board. The canvas stays open for whoever is on it. */
export function retireClaude(roomId: string) {
  const canvas = g.__openroomCanvas?.canvases.get(roomId)
  if (!canvas?.claude) return
  const claude = canvas.claude
  canvas.claude = undefined
  canvas.off()
  canvas.off = () => {}
  claude.close()
  if (canvas.socketRoom.getNumActiveSessions() === 0) void evict(roomId)
}

/** Save a finished meeting's canvas and drop it from memory. */
async function evict(roomId: string) {
  const s = g.__openroomCanvas
  const canvas = s?.canvases.get(roomId)
  if (!s || !canvas || canvas.claude) return
  await s.persist.flush({ kind: 'canvas', id: roomId })
  // someone joined while we saved: keep it
  if (s.canvases.get(roomId) !== canvas || canvas.socketRoom.getNumActiveSessions() > 0) return
  canvas.socketRoom.close()
  s.canvases.delete(roomId)
  log(roomId, 'canvas', { event: 'closed idle canvas' })
}

/** A deleted meeting: drop its canvas and tell everyone still on it that it's gone (they stop retrying). */
export function closeCanvas(roomId: string) {
  const canvas = g.__openroomCanvas?.canvases.get(roomId)
  if (!canvas) return
  canvas.off()
  canvas.claude?.close()
  for (const ws of canvas.sockets) ws.close(TLSyncErrorCloseEventCode, TLSyncErrorCloseEventReason.NOT_FOUND)
  canvas.socketRoom.close()
  g.__openroomCanvas!.canvases.delete(roomId)
}
