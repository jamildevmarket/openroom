import { randomUUID } from 'node:crypto'
import type { Mastra } from '@mastra/core'
import type { CreateRoomBody, Room, TranscriptSegment } from '@openroom/shared'
import { closeCanvas, openCanvas, retireClaude } from '../canvas/server.ts'
import { env, meetingBot, missingModelKeys, modelsReady } from '../env.ts'
import { errorText, log } from '../log.ts'
import { runBoardAgent } from '../loops/board.ts'
import { highlight, routeAsk, tooShort } from '../loops/highlighter.ts'
import { NOTES_WRITER_TIMEOUT_MS, replaySummary, writeSummary } from '../loops/notes-writer.ts'
import { failureReason, TIMEOUT_MS } from '../loops/model.ts'
import { runTeammate } from '../loops/teammate.ts'
import type { Ask } from '../loops/types.ts'
import { DeviceMeeting } from '../meeting/device.ts'
import { loadScript, MockMeeting } from '../meeting/mock.ts'
import { RecallMeeting } from '../meeting/recall.ts'
import { StartError, type MeetingCallbacks, type MeetingSource } from '../meeting/types.ts'
import { VexaMeeting } from '../meeting/vexa.ts'
import { ScriptedAgent } from './scripted-agent.ts'
import { rooms } from './store.ts'

/**
 * Runs one meeting. The meeting source feeds transcript segments in, and
 * three loops turn them into the board:
 *
 *   highlighter   every finished sentence → Haiku → sticky notes, and
 *                 whether it was said to Claude                    (loops/highlighter.ts)
 *   board agent   every ~25 s, or "Claude, draw …" → Opus + board tools (loops/board.ts)
 *   teammate      every ~40 s, after an open question, or "Claude, what …?"
 *                 → Opus + web search → a message in the panel     (loops/teammate.ts)
 *
 * A request to Claude runs one agent: the highlighter says whether a sentence
 * asks for a change to the board or asks a question, and a typed request is
 * sorted the same way (or the quick-ask button says).
 *
 * This file is the lifecycle around them: start, queueing, ending, disposal.
 * A demo replay with agent: 'scripted' (or without an API key) replays a
 * recorded agent run instead (room/scripted-agent.ts), through the same store calls.
 */

/**
 * Only when the highlighter call fails: a sentence that opens with the name
 * ("Claude, …", "hey Claude …") still reaches both agents, the way it did before
 * the highlighter decided. Speech-to-text often writes clod / clode / claud.
 */
const VOCATIVE = /^[^\p{L}]*((hey|hi|ok|okay|so)[\s,]+)?(claude?|clode|clod|openroom|клод|клауд)(?=[^\p{L}]|$)/iu
/** at most this many waiting sentences go to the highlighter in one call */
const HIGHLIGHT_BATCH = 8
/** a failed ask is tried this many more times, after 5 s and then 10 s */
const MAX_RETRIES = 2
/** at most this many questions waiting per agent */
const MAX_ASKS = 20
/** at least this long between two teammate messages nobody asked for, so it doesn't chatter */
const TEAMMATE_QUIET_MS = 60_000
/** failures in a row before the room is told Claude is having trouble */
const TROUBLE_AFTER: Record<'highlighter' | 'board agent' | 'teammate', number> = {
  highlighter: 3,
  'board agent': 2,
  teammate: 2,
}
const shortId = () => randomUUID().slice(0, 8)
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
/** Wait for all of `work`, but no longer than `ms`. */
const settle = (work: (Promise<unknown> | undefined)[], ms: number) =>
  Promise.race([Promise.allSettled(work), sleep(ms)])

/**
 * One agent that runs at most once at a time. Questions wait in order and
 * each leaves the queue only after a run with it succeeded; automatic
 * refreshes ("anything new?") need no queue: the next tick asks again.
 */
class Lane {
  readonly asks: Ask[] = []
  running?: Promise<void>
  closed = false
  private retryAt = 0
  private retryTimer?: NodeJS.Timeout

  constructor(
    private run: (ask?: Ask) => Promise<void>,
    private wantsRefresh: () => boolean,
    private gaveUp: (ask: Ask) => void,
  ) {}

  /** Run now if idle: the oldest question first, else a refresh if there's something new. */
  kick() {
    if (this.running || this.closed || Date.now() < this.retryAt) return
    const ask = this.asks[0]
    if (!ask && !this.wantsRefresh()) return
    this.running = this.once(ask).finally(() => {
      this.running = undefined
      // someone asked while it was busy: answer them now, not on the next tick
      if (this.asks.length) this.kick()
    })
  }

  /** One last run at the end of the meeting, even though the lane is closed. */
  async last() {
    await this.running
    if (this.asks[0] || this.wantsRefresh()) await this.once(this.asks[0])
  }

  private async once(ask?: Ask) {
    try {
      await this.run(ask)
      if (ask) this.drop(ask)
    } catch {
      if (!ask) return // a refresh: the next tick tries again
      if (++ask.attempts > MAX_RETRIES) {
        this.drop(ask)
        this.gaveUp(ask)
        return
      }
      const delay = 5_000 * 2 ** (ask.attempts - 1)
      this.retryAt = Date.now() + delay
      clearTimeout(this.retryTimer)
      this.retryTimer = setTimeout(() => this.kick(), delay)
    }
  }

  private drop(ask: Ask) {
    const i = this.asks.findIndex(a => a.id === ask.id)
    if (i !== -1) this.asks.splice(i, 1)
  }

  close() {
    this.closed = true
    clearTimeout(this.retryTimer)
  }
}

export type AskResult = 'queued' | 'ended' | 'replay' | 'busy'

export class RoomController {
  private source: MeetingSource
  private board: Lane
  private teammate?: Lane
  private timers: NodeJS.Timeout[] = []
  /** highlighter calls, one at a time so notes arrive in transcript order (settles when the queue is empty) */
  private highlighterQueue: Promise<void> = Promise.resolve()
  private highlighterBusy = false
  /** final segments waiting for the highlighter, with when they arrived */
  private pending: { segment: TranscriptSegment; at: number }[] = []
  /** final segments the highlighter has seen: each id is judged once, even if the STT revises it */
  private judged = new Set<string>()
  /** final segments each agent had seen at its last successful run */
  private boardSeen = 0
  /** notes the board agent had seen: a sticky that landed after its last run still needs sorting */
  private boardNotesSeen = 0
  private teammateSeen = 0
  private lastUnprompted = 0
  private failures = { highlighter: 0, 'board agent': 0, teammate: 0 }
  private troubleNotice?: string
  private greeted = false
  /** the meeting is ending: no more segments or questions are taken */
  private closing = false
  private ending?: Promise<void>
  /** the meeting was deleted: drop any late work instead of touching a room that's gone */
  private gone = false

  constructor(
    private mastra: Mastra,
    private roomId: string,
    makeSource: (cb: MeetingCallbacks) => MeetingSource,
    private scripted?: ScriptedAgent,
  ) {
    this.source = makeSource({
      onJoined: () => void this.onJoined(),
      onSegment: s => this.onSegment(s),
      onEnded: () => void this.end(),
      onNotice: notice => rooms.setNotice(this.roomId, notice),
    })
    // what's already in the room (a restarted meeting) has been judged
    for (const s of rooms.require(roomId).segments) if (s.final) this.judged.add(s.id)
    this.boardSeen = this.teammateSeen = this.finals()
    this.boardNotesSeen = this.notes()

    this.board = new Lane(
      async ask => {
        const [finals, notes] = [this.finals(), this.notes()]
        await this.attempt('board agent', () => runBoardAgent(this.mastra, this.roomId, ask))
        this.boardSeen = finals
        this.boardNotesSeen = notes
      },
      () => this.finals() > this.boardSeen || this.notes() !== this.boardNotesSeen,
      ask => log(this.roomId, 'board agent', { event: 'gave up on a question', ask: ask.id }),
    )
    if (env.OPENROOM_TEAMMATE === 'on') {
      this.teammate = new Lane(
        async ask => {
          const upTo = this.finals()
          const posted = await this.attempt('teammate', () =>
            runTeammate(this.mastra, this.roomId, ask, text => this.source.postChat(text)),
          )
          this.teammateSeen = upTo
          if (posted.length && !ask) this.lastUnprompted = Date.now()
        },
        () =>
          this.finals() >= 4 &&
          this.finals() > this.teammateSeen &&
          Date.now() - this.lastUnprompted >= TEAMMATE_QUIET_MS,
        ask => {
          // tell the person, instead of "Sent to Claude" and then nothing
          log(this.roomId, 'teammate', { event: 'gave up on a question', ask: ask.id })
          if (!this.gone && rooms.get(this.roomId)) {
            rooms.addSuggestion(this.roomId, {
              kind: 'answer',
              title: 'Couldn’t answer that',
              text: 'Claude ran into a problem answering this. Ask again in a moment.',
              sources: [],
              segmentIds: [],
              askedBy: ask.from,
              asked: ask.text,
            })
          }
        },
      )
    }
  }

  /** the meeting bot behind this room (the Recall webhook hands it transcript lines) */
  get meeting() {
    return this.source
  }

  async start() {
    await this.source.start()
    if (this.source.botId) rooms.setBot(this.roomId, this.source.botId)
    this.startTimers()
  }

  /** After a server restart: follow the bot that is still in the call. */
  async resume() {
    if (!this.source.resume) throw new Error('this meeting source can’t be picked up again')
    this.greeted = true // they already have the link
    await this.source.resume()
    rooms.setNotice(this.roomId, undefined)
    rooms.doneWorking(this.roomId)
    this.startTimers()
  }

  private startTimers() {
    if (this.scripted) return
    this.timers.push(setInterval(() => this.board.kick(), env.OPENROOM_BOARD_MS))
    if (this.teammate) this.timers.push(setInterval(() => this.teammate?.kick(), env.OPENROOM_TEAMMATE_MS))
  }

  /**
   * Someone typed in the board's "Ask Claude" box. It goes to one agent: the
   * one the quick-ask button names, else the one a quick classification picks.
   */
  ask(text: string, from: string, selection?: string[], to?: 'board' | 'teammate'): AskResult {
    if (this.closing) return 'ended'
    if (this.scripted) return 'replay'
    const lane = (to: 'board' | 'teammate') => (to === 'teammate' && this.teammate ? this.teammate : this.board)
    if (to) return this.queue(lane(to), { from, text, spoken: false, selection, createdAt: Date.now() })
    if (this.board.asks.length >= MAX_ASKS || (this.teammate?.asks.length ?? 0) >= MAX_ASKS) return 'busy'
    const createdAt = Date.now()
    void routeAsk(this.mastra, this.roomId, text, from, selection).then(choice => {
      if (this.closing || this.gone) return
      this.queue(lane(choice), { from, text, spoken: false, selection, createdAt })
    })
    return 'queued'
  }

  private queue(lane: Lane, ask: Omit<Ask, 'id' | 'attempts'>): AskResult {
    if (lane.asks.length >= MAX_ASKS) return 'busy'
    lane.asks.push({ ...ask, id: shortId(), attempts: 0 })
    lane.kick()
    return 'queued'
  }

  private async onJoined() {
    if (this.closing) return
    rooms.setNotice(this.roomId, undefined)
    rooms.setStatus(this.roomId, 'listening')
    if (this.greeted) return
    this.greeted = true
    await this.source.postChat(
      `Hi, I'm openroom. I'm listening and keeping a live board of this call: ${env.PUBLIC_BOARD_URL}/r/${this.roomId}`,
    )
  }

  private onSegment(segment: TranscriptSegment) {
    if (this.closing) return
    rooms.upsertSegment(this.roomId, segment)
    if (!segment.final || this.judged.has(segment.id)) return
    this.judged.add(segment.id)

    if (this.scripted) return this.scripted.onFinal(segment)
    if (tooShort(segment)) return // "Yeah." holds no note and no request
    this.pending.push({ segment, at: Date.now() })
    this.pumpHighlighter()
  }

  /** One highlighter call at a time; whatever piled up meanwhile goes in the next call together. */
  private pumpHighlighter() {
    if (this.highlighterBusy) return
    this.highlighterBusy = true
    this.highlighterQueue = (async () => {
      while (this.pending.length && !this.gone) await this.highlightBatch(this.pending.splice(0, HIGHLIGHT_BATCH))
    })().finally(() => {
      this.highlighterBusy = false
    })
  }

  private async highlightBatch(batch: { segment: TranscriptSegment; at: number }[]) {
    if (this.gone) return
    const segments = batch.map(b => b.segment)
    try {
      const { question, judged } = await this.attempt('highlighter', () =>
        highlight(this.mastra, this.roomId, segments, batch[0].at),
      )
      if (this.gone) return
      // said to Claude: the board agent for a change to the board, the teammate for a question.
      // (Also while the meeting is ending: the board's last pass takes a request made in the last sentence.)
      for (const { segment, addressed } of judged) {
        if (addressed === 'none') continue
        const lane = addressed === 'board' ? this.board : this.teammate
        if (!lane) {
          log(this.roomId, 'teammate', { event: 'question not answered: the teammate is off', segment: segment.id })
          continue
        }
        this.queue(lane, { from: segment.speaker, text: segment.text, spoken: true, createdAt: batch[0].at })
        log(this.roomId, 'room', { event: 'asked out loud', segment: segment.id, to: addressed === 'board' ? 'board agent' : 'teammate' })
      }
      // an open question: the teammate may know (or can look up) the answer
      if (question) this.teammate?.kick()
    } catch {
      // logged by the call. A sentence that opens with "Claude, …" still gets an answer.
      for (const { segment, at } of batch) {
        if (this.gone || !VOCATIVE.test(segment.text)) continue
        const ask = { from: segment.speaker, text: segment.text, spoken: true, createdAt: at }
        this.queue(this.board, ask)
        if (this.teammate) this.queue(this.teammate, ask)
      }
    }
  }

  /** Run one loop, keeping count of failures in a row: a few and the room is told, one success clears it. */
  private async attempt<T>(loop: keyof typeof TROUBLE_AFTER, run: () => Promise<T>): Promise<T> {
    try {
      const result = await run()
      this.failures[loop] = 0
      if (this.troubleNotice && Object.values(this.failures).every(n => n === 0)) {
        if (rooms.get(this.roomId)?.notice === this.troubleNotice) rooms.setNotice(this.roomId, undefined)
        this.troubleNotice = undefined
      }
      return result
    } catch (err) {
      if (++this.failures[loop] >= TROUBLE_AFTER[loop] && !this.gone && !this.closing) {
        const what = { highlighter: 'taking notes', 'board agent': 'drawing the board', teammate: 'answering' }[loop]
        this.troubleNotice = `Claude is having trouble ${what} (${failureReason(err)})`
        rooms.setNotice(this.roomId, this.troubleNotice)
      }
      throw err
    }
  }

  private finals() {
    return rooms.get(this.roomId)?.segments.filter(s => s.final).length ?? 0
  }

  private notes() {
    return rooms.get(this.roomId)?.notes.filter(n => !n.dismissed).length ?? 0
  }

  /**
   * End the meeting, in this order: stop taking speech and questions, let
   * work in flight finish, draw the board one last time over the final notes,
   * leave the call, have the notes writer write the summary (loops/notes-writer.ts), and only then
   * mark it ended (which is final).
   */
  end(): Promise<void> {
    this.ending ??= this.finish()
    return this.ending
  }

  private async finish() {
    this.close()
    this.source.stopListening?.()
    // the Notes tab says "Writing the summary…" from here until it lands
    const wantSummary = !this.gone && this.finals() > 0
    if (wantSummary) rooms.setSummary(this.roomId, { status: 'writing', startedAt: Date.now() })
    // every model call has its own deadline; these are a backstop
    await settle([this.highlighterQueue, this.scripted?.drain(), this.teammate?.running, this.board.running], TIMEOUT_MS['board agent'] + 5_000)
    if (!this.scripted && !this.gone) await settle([this.board.last()], TIMEOUT_MS['board agent'] + 5_000)
    const dropped = (this.teammate?.asks.length ?? 0) + this.board.asks.length
    if (dropped) log(this.roomId, 'room', { event: 'questions left unanswered at the end', count: dropped })
    await this.source.stop().catch(err => log(this.roomId, 'room', { event: 'leave failed', error: errorText(err) }))
    if (wantSummary && !this.gone) await this.summarize()
    if (this.gone) return
    // "having trouble" means nothing once it's over
    if (this.troubleNotice && rooms.get(this.roomId)?.notice === this.troubleNotice) rooms.setNotice(this.roomId, undefined)
    rooms.setStatus(this.roomId, 'ended')
    log(this.roomId, 'room', { event: 'ended' })
    // Claude's last strokes need a moment to land on the canvas, then it leaves the board
    setTimeout(() => retireClaude(this.roomId), 3_000)
    controllers.delete(this.roomId)
  }

  /**
   * The summary people keep: the notes writer, one model call over the whole
   * meeting (a replay builds it from its recorded stickies). If it fails or runs
   * out of time the meeting still ends, and the Notes tab keeps the live notes.
   */
  private async summarize() {
    const room = rooms.get(this.roomId)
    if (!room) return
    try {
      const { content, model } = this.scripted
        ? { content: replaySummary(room), model: 'replay' }
        : await Promise.race([
            writeSummary(this.mastra, room),
            sleep(NOTES_WRITER_TIMEOUT_MS + 5_000).then(() => Promise.reject(new Error('notes writer timed out'))),
          ])
      if (this.gone) return
      rooms.setSummary(this.roomId, { status: 'ready', by: model, createdAt: Date.now(), ...content })
    } catch (err) {
      // logged by the call (or the backstop above); the live notes stay
      log(this.roomId, 'room', { event: 'summary not written', error: errorText(err) })
      if (!this.gone) rooms.setSummary(this.roomId, undefined)
    }
  }

  /** Stop taking new work. */
  private close() {
    this.closing = true
    for (const t of this.timers) clearInterval(t)
    this.board.close()
    this.teammate?.close()
  }

  /**
   * The server is stopping. Either the bot leaves and the meeting ends here,
   * or (OPENROOM_SHUTDOWN_BOTS=stay) it stays in the call and the next server
   * picks it up (mastra/boot.ts). A replay can't be picked up, so it ends.
   */
  async shutdown() {
    this.close()
    // a bot can be found again by its id; a capturing browser reconnects by itself
    const findable = Boolean(this.source.botId) || this.source instanceof DeviceMeeting
    const stay = env.OPENROOM_SHUTDOWN_BOTS === 'stay' && Boolean(this.source.resume) && findable
    if (stay) {
      rooms.setNotice(this.roomId, 'The server is restarting · Claude will be back in a moment')
      log(this.roomId, 'room', { event: 'shutdown, bot stays in the call' })
      return
    }
    await this.source.stop().catch(() => {})
    rooms.setNotice(this.roomId, 'Stopped when the server restarted')
    rooms.setStatus(this.roomId, 'ended')
    log(this.roomId, 'room', { event: 'shutdown, meeting ended' })
  }

  /** A start that failed: stop whatever this attempt started (a bot it created leaves the call). */
  async abort() {
    this.gone = true
    this.close()
    await this.source.stop().catch(() => {})
  }

  /** The meeting was deleted. Stop the timers; runs already in flight finish quietly. */
  dispose() {
    this.gone = true
    this.close()
  }
}

const controllers = new Map<string, RoomController>()

export const getController = (roomId: string) => controllers.get(roomId)
export const liveControllers = () => [...controllers.values()]

/** How to start a room's meeting source, checked before anything is created. */
async function prepare(body: CreateRoomBody, hasKey: boolean) {
  if (body.source === 'mock') {
    const { lines, meetingDate } = await loadScript(body.script)
    const scripted = body.agent === 'scripted' || !hasKey
    if (scripted && body.agent !== 'scripted') {
      console.warn(`[openroom] No ${missingModelKeys(env).join(', ')}: replaying the scripted agent run for this mock meeting.`)
    }
    const agent = scripted ? await ScriptedAgent.load(body.script) : undefined
    return {
      source: 'mock' as const,
      meetingDate,
      agent,
      makeSource: (_roomId: string) => (cb: MeetingCallbacks) => new MockMeeting(cb, lines, body.speed),
    }
  }
  if (body.source === 'device') {
    if (!hasKey) throw new StartError(`The AI models aren’t set up on the server (${missingModelKeys(env).join(', ')})`, 503)
    return {
      source: 'device' as const,
      meetingDate: undefined,
      agent: undefined,
      makeSource: (roomId: string) => (cb: MeetingCallbacks) => new DeviceMeeting(cb, roomId),
    }
  }
  // a real call: the bot the server is set to use; else the one asked for, if it's set up; else the only one set up
  const requested = body.source
  const configured = (kind: 'recall' | 'vexa') => (kind === 'recall' ? Boolean(env.RECALL_API_KEY) : Boolean(env.VEXA_API_URL))
  const kind = env.OPENROOM_MEETING_BOT ?? (configured(requested) ? requested : meetingBot())
  if (!kind) throw new StartError('No meeting bot is set up on the server (RECALL_API_KEY or VEXA_API_URL)', 503)
  if (!hasKey) throw new StartError(`The AI models aren’t set up on the server (${missingModelKeys(env).join(', ')})`, 503)
  const url = body.meetingUrl
  if (!url) throw new StartError('A Google Meet link is required')
  return {
    source: kind,
    meetingDate: undefined,
    agent: undefined,
    makeSource: (roomId: string) => (cb: MeetingCallbacks) =>
      kind === 'recall' ? new RecallMeeting(cb, url, roomId) : new VexaMeeting(cb, url, roomId),
  }
}

/**
 * Start a meeting. Everything that can be checked is checked first; if
 * anything fails after the room exists, all of it is undone (controller,
 * bot, canvas, saved room), so a failed start leaves nothing behind.
 */
export async function openRoom(mastra: Mastra, body: CreateRoomBody) {
  const plan = await prepare(body, modelsReady())
  const room = rooms.create({
    title: body.title || 'Untitled meeting',
    meetingUrl: body.meetingUrl,
    source: plan.source,
    agent: plan.agent ? 'scripted' : 'live',
    ...(plan.meetingDate ? { meetingDate: plan.meetingDate } : {}),
  })
  let controller: RoomController | undefined
  try {
    // the shared whiteboard, with Claude on it
    openCanvas(room.id)
    controller = new RoomController(mastra, room.id, plan.makeSource(room.id), plan.agent?.(room.id, body.speed))
    controllers.set(room.id, controller)
    await controller.start()
    log(room.id, 'room', { event: 'started', source: plan.source, agent: room.agent })
    return room
  } catch (err) {
    log(room.id, 'room', { event: 'start failed', error: errorText(err) })
    await controller?.abort()
    controllers.delete(room.id)
    closeCanvas(room.id)
    rooms.delete(room.id)
    throw err
  }
}

/**
 * After a restart: a meeting that was live gets a controller again, following
 * the same bot. If that isn't possible (a replay, an unknown bot, a bot that
 * left meanwhile), the meeting ends with a notice saying why.
 */
export async function reattachRoom(mastra: Mastra, room: Room) {
  let controller: RoomController | undefined
  try {
    if (room.source === 'mock') throw new Error('a replay can’t be picked up again')
    let make: (cb: MeetingCallbacks) => MeetingSource
    if (room.source === 'device') {
      // the meeting clock goes on from the last line
      const at = Math.max(0, ...room.segments.map(s => s.startMs))
      make = cb => new DeviceMeeting(cb, room.id, at)
    } else {
      if (!room.meetingUrl || !room.botId) throw new Error('no saved bot to follow')
      const { meetingUrl, botId } = room
      make = cb =>
        room.source === 'recall' ? new RecallMeeting(cb, meetingUrl, room.id, botId) : new VexaMeeting(cb, meetingUrl, room.id)
    }
    controller = new RoomController(mastra, room.id, make)
    controllers.set(room.id, controller)
    await controller.resume()
    openCanvas(room.id)
    log(room.id, 'room', { event: 'picked up after restart', source: room.source })
  } catch (err) {
    controller?.dispose()
    controllers.delete(room.id)
    rooms.setNotice(room.id, 'Stopped when the server restarted')
    rooms.setStatus(room.id, 'ended')
    log(room.id, 'room', { event: 'interrupted by restart', reason: errorText(err) })
  }
}

/** Forget a deleted meeting's controller so nothing runs against it again. */
export function closeRoom(roomId: string) {
  controllers.get(roomId)?.dispose()
  controllers.delete(roomId)
}
