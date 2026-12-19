import { timingSafeEqual } from 'node:crypto'
import { registerApiRoute, type MiddlewareHandler } from '@mastra/core/server'
import { AskBody, CreateRoomBody, type RoomEvent } from '@openroom/shared'
import type { z } from 'zod'
import { closeCanvas, syncListening } from '../canvas/server.ts'
import { env, modelsReady } from '../env.ts'
import { errorText, log } from '../log.ts'
import { RecallMeeting, recallTokenOk } from '../meeting/recall.ts'
import { StartError } from '../meeting/types.ts'
import { deleteAssets, MAX_ASSET_BYTES, readAsset, readCapped, saveAsset } from '../room/assets.ts'
import { closeRoom, getController, openRoom, rewriteSummary } from '../room/controller.ts'
import { rooms } from '../room/store.ts'
import { storageWritable } from './boot.ts'

/**
 * openroom's HTTP API, served by the Mastra server next to its built-in routes.
 * The browser never calls it directly: the web app forwards /api/rooms/* here
 * with the x-openroom-agent-token header (AGENT_TOKEN).
 *
 *   GET  /health              liveness, served by Mastra itself (no token)
 *   GET  /ready               sync socket bound, data dir writable, API key set
 *   POST /rooms               start a meeting (a bot joining a Meet, or a device capturing the audio)
 *   GET  /rooms               every meeting, newest first (the list on the home page)
 *   GET  /rooms/:id           room snapshot
 *   DELETE /rooms/:id         delete a finished meeting and its board
 *   GET  /rooms/:id/events    live updates (Server-Sent Events)
 *   POST /rooms/:id/ask       "Ask Claude" box on the board
 *   POST /rooms/:id/end       end the meeting now
 *   POST /rooms/:id/summary   write a finished meeting's summary again (202; it streams in when done)
 *   POST /rooms/:id/assets    an image dropped on the board (raw body, ≤ 5 MB, png/jpeg/gif/webp) → { file }
 *   GET  /rooms/:id/assets/:file   that image
 *   POST /recall/:id          Recall's transcript webhook (via the web app's /hooks/recall/:id; HMAC token, no agent token)
 */

/** Every route but /health and the Recall webhook needs the agent token, when one is set. Mastra's own /api routes too. */
export const requireAgentToken: MiddlewareHandler = async (c, next) => {
  if (!env.AGENT_TOKEN) return next()
  const path = new URL(c.req.url).pathname
  if (path === '/health' || path.startsWith('/recall/')) return next()
  const got = Buffer.from(c.req.header('x-openroom-agent-token') ?? '')
  const want = Buffer.from(env.AGENT_TOKEN)
  if (got.length !== want.length || !timingSafeEqual(got, want)) return c.json({ error: 'unauthorized' }, 401)
  return next()
}

/** A request body, parsed with `schema`. Malformed JSON is an error, never a default. */
async function parseBody<S extends z.ZodType>(req: { json(): Promise<unknown> }, schema: S) {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return { ok: false as const, error: 'The request body must be JSON' }
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) return { ok: false as const, error: parsed.error.issues[0]?.message ?? 'Invalid request', issues: parsed.error.issues }
  return { ok: true as const, data: parsed.data as z.output<S> }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
/** rooms we already logged an ignored webhook for (Recall can send a few more after the end) */
const ignoredWebhooks = new Set<string>()

export const routes = [
  registerApiRoute('/ready', {
    method: 'GET',
    handler: async c => {
      const checks = { sync: syncListening(), storage: storageWritable(), modelKeys: modelsReady() }
      const ok = Object.values(checks).every(Boolean)
      return c.json({ ok, ...checks }, ok ? 200 : 503)
    },
  }),

  registerApiRoute('/rooms', {
    method: 'POST',
    handler: async c => {
      const body = await parseBody(c.req, CreateRoomBody)
      if (!body.ok) return c.json({ error: body.error, issues: body.issues }, 400)
      try {
        const room = await openRoom(c.get('mastra'), body.data)
        return c.json({ id: room.id, url: `/r/${room.id}` }, 201)
      } catch (err) {
        // a reason people can act on ("Not a Google Meet link"); provider and file errors stay in the log
        if (err instanceof StartError) return c.json({ error: err.message }, err.status)
        log(undefined, 'server', { event: 'start failed', error: errorText(err) })
        return c.json({ error: 'Couldn’t start the meeting. Try again in a moment.' }, 502)
      }
    },
  }),

  registerApiRoute('/rooms', {
    method: 'GET',
    handler: async c => c.json(rooms.list()),
  }),

  registerApiRoute('/rooms/:id', {
    method: 'DELETE',
    handler: async c => {
      const id = c.req.param('id')
      const room = rooms.get(id)
      if (!room) return c.json({ error: 'not found' }, 404)
      if (room.status !== 'ended') return c.json({ error: 'The meeting is still running' }, 409)
      closeRoom(id)
      rooms.delete(id) // open boards get a `deleted` event and their stream closes
      closeCanvas(id) // and their whiteboard socket closes with NOT_FOUND
      void deleteAssets(id).catch(err => log(id, 'room', { event: 'could not delete images', error: errorText(err) }))
      log(id, 'room', { event: 'deleted' })
      return c.json({ ok: true })
    },
  }),

  registerApiRoute('/rooms/:id', {
    method: 'GET',
    handler: async c => {
      const room = rooms.get(c.req.param('id'))
      return room ? c.json(room) : c.json({ error: 'not found' }, 404)
    },
  }),

  registerApiRoute('/rooms/:id/events', {
    method: 'GET',
    handler: async c => {
      const id = c.req.param('id')
      const room = rooms.get(id)
      if (!room) return c.json({ error: 'not found' }, 404)

      const encoder = new TextEncoder()
      let close = () => {}
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          let closed = false
          let unsubscribe = () => {}
          let ping: NodeJS.Timeout | undefined
          close = () => {
            if (closed) return
            closed = true
            unsubscribe()
            clearInterval(ping)
            try {
              stream.close()
            } catch {}
          }
          // one broken stream must never throw into whoever changed the room
          const write = (text: string) => {
            if (closed) return
            try {
              stream.enqueue(encoder.encode(text))
            } catch {
              close()
            }
          }
          const send = (event: RoomEvent) => {
            write(`data: ${JSON.stringify(event)}\n\n`)
            if (event.type === 'deleted') close()
          }
          send({ type: 'snapshot', room })
          unsubscribe = rooms.subscribe(id, send)
          ping = setInterval(() => write(': ping\n\n'), 15_000)
          c.req.raw.signal.addEventListener('abort', () => close())
        },
        cancel() {
          close()
        },
      })
      return new Response(body, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      })
    },
  }),

  registerApiRoute('/rooms/:id/ask', {
    method: 'POST',
    handler: async c => {
      const room = rooms.get(c.req.param('id'))
      if (!room) return c.json({ error: 'not found' }, 404)
      const controller = getController(room.id)
      if (room.status === 'ended' || !controller) return c.json({ error: 'Meeting has ended' }, 409)
      const body = await parseBody(c.req, AskBody)
      if (!body.ok) return c.json({ error: body.error, issues: body.issues }, 400)
      const result = controller.ask(body.data.text, body.data.from, body.data.selection)
      if (result === 'ended') return c.json({ error: 'Meeting has ended' }, 409)
      if (result === 'busy') return c.json({ error: 'Claude has too many questions waiting. Try again in a moment.' }, 429)
      return c.json({ ok: true })
    },
  }),

  registerApiRoute('/rooms/:id/end', {
    method: 'POST',
    handler: async c => {
      const id = c.req.param('id')
      const room = rooms.get(id)
      if (!room) return c.json({ error: 'not found' }, 404)
      if (room.status === 'ended') return c.json(room)
      const controller = getController(id)
      if (controller) {
        // ending waits for Claude's last board pass; don't hold the request for all of it
        await Promise.race([controller.end(), sleep(5_000)])
      } else {
        // nothing is running it (it should have been picked up at boot): just close it
        rooms.setStatus(id, 'ended')
      }
      log(id, 'room', { event: 'end requested' })
      return c.json(rooms.get(id) ?? room)
    },
  }),

  registerApiRoute('/rooms/:id/summary', {
    method: 'POST',
    handler: async c => {
      const id = c.req.param('id')
      if (!rooms.get(id)) return c.json({ error: 'not found' }, 404)
      const result = rewriteSummary(c.get('mastra'), id)
      if (result === 'live') return c.json({ error: 'The summary is written when the meeting ends' }, 409)
      if (result === 'busy') return c.json({ error: 'The summary is already being written' }, 409)
      if (result === 'empty') return c.json({ error: 'Nobody said anything in this meeting' }, 400)
      return c.json({ ok: true }, 202)
    },
  }),

  registerApiRoute('/rooms/:id/assets', {
    method: 'POST',
    handler: async c => {
      const id = c.req.param('id')
      if (!rooms.get(id)) return c.json({ error: 'not found' }, 404)
      const declared = Number(c.req.header('content-length') ?? 0)
      if (declared > MAX_ASSET_BYTES) return c.json({ error: 'Images can be at most 5 MB' }, 413)
      const body = await readCapped(c.req.raw.body, MAX_ASSET_BYTES)
      if (!body.ok) return c.json({ error: 'Images can be at most 5 MB' }, 413)
      try {
        const saved = await saveAsset(id, body.bytes)
        if ('error' in saved) return c.json({ error: saved.error }, saved.status)
        log(id, 'canvas', { event: 'image uploaded', bytes: body.bytes.byteLength })
        return c.json({ file: saved.file }, 201)
      } catch (err) {
        log(id, 'canvas', { event: 'image upload failed', error: errorText(err) })
        return c.json({ error: 'Couldn’t save the image. Try again.' }, 500)
      }
    },
  }),

  registerApiRoute('/rooms/:id/assets/:file', {
    method: 'GET',
    handler: async c => {
      const asset = await readAsset(c.req.param('id'), c.req.param('file'))
      if (!asset) return c.json({ error: 'not found' }, 404)
      return new Response(new Uint8Array(asset.bytes), {
        headers: {
          'Content-Type': asset.type,
          'Content-Length': String(asset.bytes.byteLength),
          // the name is random and never reused: the bytes behind it never change
          'Cache-Control': 'private, max-age=31536000, immutable',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      })
    },
  }),

  registerApiRoute('/recall/:id', {
    method: 'POST',
    handler: async c => {
      const id = c.req.param('id')
      if (!recallTokenOk(id, c.req.query('token'))) return c.json({ error: 'bad token' }, 401)
      let body: unknown
      try {
        body = await c.req.json()
      } catch {
        return c.json({ error: 'The request body must be JSON' }, 400)
      }
      const meeting = getController(id)?.meeting
      // answer 200 even for a room that's gone, so Recall doesn't keep retrying
      if (meeting instanceof RecallMeeting) meeting.handleEvent(body)
      else if (!ignoredWebhooks.has(id)) {
        ignoredWebhooks.add(id)
        log(id, 'recall', { event: 'webhook ignored', reason: 'no live meeting for this room' })
      }
      return c.json({ ok: true })
    },
  }),
]
