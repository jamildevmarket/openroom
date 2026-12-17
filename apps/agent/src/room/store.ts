import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  emptyBoard,
  Room as RoomSchema,
  type Activity,
  type AgentStatus,
  type MeetingSummary,
  type Note,
  type Room,
  type RoomEvent,
  type RoomSummary,
  type TranscriptSegment,
} from '@openroom/shared'
import { boardOps, type BoardOpName, type OpResult } from './board-ops.ts'
import { layoutDiagram } from './layout.ts'
import type { Persist } from './persist.ts'

const shortId = () => randomUUID().slice(0, 8)

/**
 * The meeting's status, owned here and nowhere else:
 *
 *   joining ──▶ listening ⇄ thinking ⇄ drawing
 *      └────────────┴───────────┴─────────┴──▶ ended   (final)
 *
 * Anything may end a meeting; nothing brings an ended one back. A late tool
 * call or a question typed after the end can't flip it to "Listening" again.
 */
const NEXT: Record<AgentStatus, readonly AgentStatus[]> = {
  joining: ['listening', 'ended'],
  listening: ['thinking', 'drawing', 'ended'],
  thinking: ['listening', 'drawing', 'ended'],
  drawing: ['listening', 'thinking', 'ended'],
  ended: [],
}

/** A meeting's line in the list on the home page. */
function listEntry(r: Room): RoomSummary {
  const notes = r.notes.filter(n => !n.dismissed)
  return {
    id: r.id,
    title: r.title,
    source: r.source,
    status: r.status,
    createdAt: r.createdAt,
    durationMs: r.segments.findLast(s => s.final)?.startMs ?? 0,
    participants: r.participants,
    topics: r.board.topics.map(t => t.title),
    notes: notes.length,
    // the summary, once written, has the deduped counts
    decisions: r.summary?.status === 'ready' ? r.summary.decisions.length : notes.filter(n => n.kind === 'decision').length,
    actions: r.summary?.status === 'ready' ? r.summary.actions.length : notes.filter(n => n.kind === 'action').length,
  }
}

/** A room just read from disk, brought up to date. */
function tidy(room: Room) {
  // meetings saved before topics had ids: give them one, so set_topic can update them
  room.board.topics.forEach((t, i) => {
    t.id ||= `topic-${i + 1}`
  })
  // a summary that was still being written when the server stopped never will be
  if (room.summary?.status === 'writing') room.summary = undefined
  return room
}

/**
 * Rooms in memory, saved to disk on every change (room/persist.ts) and loaded
 * back when the server starts. One process is plenty for a team; swap for
 * Postgres + pub/sub if it ever needs more than one.
 *
 * Finished meetings from before the start stay on disk: only their line in the
 * list is kept, and the whole room is read the first time someone opens it.
 */
export class RoomStore {
  private rooms = new Map<string, Room>()
  /** ended meetings on disk that nobody has opened since the server started */
  private archived = new Map<string, RoomSummary>()
  private bus = new EventEmitter().setMaxListeners(0)
  private persist?: Persist

  /**
   * Attach the disk and read saved meetings. Returns the ones that were live
   * when the server stopped: the caller tries to pick their bots up again
   * (mastra/boot.ts), and ends the ones it can't.
   */
  load(persist: Persist): Room[] {
    this.persist = persist
    const live: Room[] = []
    for (const room of persist.loadAll('rooms', RoomSchema)) {
      tidy(room)
      if (room.status === 'ended') {
        this.archived.set(room.id, listEntry(room))
        continue
      }
      this.rooms.set(room.id, room)
      live.push(room)
    }
    const total = this.rooms.size + this.archived.size
    if (total) console.log(`[persist] found ${total} meetings in ${persist.dir} (${live.length} were live)`)
    return live
  }

  /** Every meeting, newest first. */
  list(): RoomSummary[] {
    return [...[...this.rooms.values()].map(listEntry), ...this.archived.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Tell open boards the meeting is gone (they close their stream), then forget it. */
  delete(id: string) {
    this.bus.emit(id, { type: 'deleted' } satisfies RoomEvent)
    this.bus.removeAllListeners(id)
    this.rooms.delete(id)
    this.archived.delete(id)
    this.persist?.remove(id)
  }

  create(init: Pick<Room, 'title' | 'meetingUrl' | 'source'>): Room {
    const room: Room = {
      ...init,
      id: shortId(),
      status: 'joining',
      participants: [],
      segments: [],
      notes: [],
      board: emptyBoard(),
      activity: [],
      rev: 0,
      createdAt: Date.now(),
    }
    this.rooms.set(room.id, room)
    this.save(room.id)
    return room
  }

  get(id: string): Room | undefined {
    return this.rooms.get(id) ?? this.open(id)
  }

  /** Read a finished meeting from disk the first time someone asks for it. */
  private open(id: string): Room | undefined {
    if (!this.archived.has(id) || !this.persist) return undefined
    this.archived.delete(id)
    const loaded = this.persist.load('rooms', id, RoomSchema)
    if (!loaded.ok) return undefined
    const room = tidy(loaded.value)
    this.rooms.set(id, room)
    return room
  }

  require(id: string): Room {
    const room = this.get(id)
    if (!room) throw new Error(`Room ${id} not found`)
    return room
  }

  /** Insert or revise a transcript segment (STT engines revise partials). */
  upsertSegment(roomId: string, segment: TranscriptSegment) {
    const room = this.require(roomId)
    // keep segments in spoken order: STT can finalize them out of order, and a
    // live draft's start moves as it grows, so an update can move a segment
    const i = room.segments.findIndex(s => s.id === segment.id)
    if (i !== -1) room.segments.splice(i, 1)
    // an emptied live draft (the speaker paused) is just removed
    const gone = !segment.final && !segment.text
    const at = room.segments.findIndex(s => s.startMs > segment.startMs)
    if (!gone && at === -1) room.segments.push(segment)
    else if (!gone) room.segments.splice(at, 0, segment)
    if (!room.participants.includes(segment.speaker)) {
      room.participants.push(segment.speaker)
      this.emit(roomId, { type: 'participants', participants: room.participants })
    }
    this.emit(roomId, { type: 'segment', segment })
  }

  addNote(roomId: string, note: Omit<Note, 'id' | 'createdAt'>): Note {
    const room = this.require(roomId)
    const full: Note = { ...note, id: shortId(), createdAt: Date.now() }
    room.notes.push(full)
    this.emit(roomId, { type: 'note', note: full })
    return full
  }

  /**
   * The highlighter rewrote a note once later sentences made the idea clearer.
   * A sticky someone deleted or rewrote by hand is theirs: it's left alone.
   * Returns whether the note changed.
   */
  reviseNote(roomId: string, noteId: string, changes: Pick<Note, 'kind' | 'text' | 'owner' | 'due' | 'value' | 'quote' | 'more'>) {
    const note = this.get(roomId)?.notes.find(n => n.id === noteId)
    if (!note || note.dismissed || note.editedText !== undefined) return false
    const keys = ['kind', 'text', 'owner', 'due', 'value', 'quote', 'more'] as const
    if (keys.every(k => JSON.stringify(note[k]) === JSON.stringify(changes[k]))) return false
    const fields = note as Record<string, unknown>
    for (const k of keys) {
      if (changes[k] === undefined) delete fields[k] // owner, due, value, more: the revision dropped it
      else fields[k] = changes[k]
    }
    note.revisedAt = Date.now()
    this.emit(roomId, { type: 'note', note })
    return true
  }

  /** Someone deleted this sticky on the board: keep it out of prompts, counts and exports. */
  dismissNote(roomId: string, noteId: string) {
    const note = this.get(roomId)?.notes.find(n => n.id === noteId)
    if (!note || note.dismissed) return
    note.dismissed = true
    this.emit(roomId, { type: 'note', note })
  }

  /** Someone undid deleting this sticky: it's back in prompts, counts and exports. */
  restoreNote(roomId: string, noteId: string) {
    const note = this.get(roomId)?.notes.find(n => n.id === noteId)
    if (!note?.dismissed) return
    note.dismissed = undefined
    this.emit(roomId, { type: 'note', note })
  }

  /** Someone rewrote the sticky's text on the board: that's the note's text from now on. */
  editNote(roomId: string, noteId: string, text: string) {
    const note = this.get(roomId)?.notes.find(n => n.id === noteId)
    const clean = text.trim()
    if (!note || !clean || (note.editedText ?? note.text) === clean) return
    note.editedText = clean === note.text ? undefined : clean
    this.emit(roomId, { type: 'note', note })
  }

  /**
   * Run one board op (a tool call from the board agent),
   * re-run the diagram layout if needed, broadcast, and log the activity.
   * An ended meeting's board is final: a tool call that arrives late changes nothing.
   */
  async applyOp(roomId: string, name: BoardOpName, rawInput: unknown) {
    const room = this.require(roomId)
    if (room.status === 'ended') return { ok: false, changed: false, text: 'The meeting has ended: the board is final' }
    const def = boardOps[name]
    const input = def.input.parse(rawInput)
    const apply = def.apply as (room: Room, input: unknown, nowMs: number) => OpResult
    const result = apply(room, input, this.nowMs(room))
    if (!result) return { ok: true, changed: false, text: 'Nothing changed: the board already shows that' }

    if (result.target === 'diagram') room.board.diagram = layoutDiagram(room.board.diagram)
    if (result.notes) for (const note of result.notes) this.emit(roomId, { type: 'note', note })
    else this.emit(roomId, { type: 'board', board: room.board })

    const activity: Activity = {
      id: shortId(),
      atMs: this.nowMs(room),
      text: result.text,
      target: result.target,
      refs: result.refs ?? [],
    }
    room.activity.push(activity)
    this.emit(roomId, { type: 'activity', activity })
    // the model sees what happened, in the words people see in the transcript
    return { ok: true, changed: true, text: result.text }
  }

  /** Move the status along (see NEXT). Returns false when the move isn't allowed, e.g. out of `ended`. */
  setStatus(roomId: string, status: AgentStatus): boolean {
    const room = this.get(roomId)
    if (!room) return false
    if (room.status === status) return true
    if (!NEXT[room.status].includes(status)) return false
    room.status = status
    this.emit(roomId, { type: 'status', status })
    return true
  }

  /** A run finished: back to listening, but only from thinking or drawing (never out of joining or ended). */
  doneWorking(roomId: string) {
    const status = this.get(roomId)?.status
    if (status === 'thinking' || status === 'drawing') this.setStatus(roomId, 'listening')
  }

  /** The notes writer's summary (loops/notes-writer.ts): writing, ready, or undefined to fall back to the live notes. */
  setSummary(roomId: string, summary: MeetingSummary | undefined) {
    const room = this.get(roomId)
    if (!room || (!room.summary && !summary)) return
    room.summary = summary
    this.emit(roomId, { type: 'summary', summary })
  }

  /** Shown in the header in any status; undefined clears it. */
  setNotice(roomId: string, notice?: string) {
    const room = this.get(roomId)
    if (!room || room.notice === notice) return
    room.notice = notice
    this.emit(roomId, { type: 'notice', notice })
  }

  /** The provider's id for this meeting's bot, so a restart can find it again. */
  setBot(roomId: string, botId: string | undefined) {
    const room = this.get(roomId)
    if (!room || room.botId === botId) return
    room.botId = botId
    room.rev++
    this.save(roomId)
  }

  subscribe(roomId: string, listener: (event: RoomEvent) => void) {
    this.bus.on(roomId, listener)
    return () => void this.bus.off(roomId, listener)
  }

  /** Meeting time "now": just after the newest final segment started. */
  private nowMs(room: Room) {
    const last = room.segments.findLast(s => s.final)
    return last ? last.startMs + 1 : 0
  }

  private emit(roomId: string, event: RoomEvent) {
    const room = this.rooms.get(roomId)
    if (room) room.rev++
    this.bus.emit(roomId, event)
    this.save(roomId)
  }

  private save(roomId: string) {
    this.persist?.saveSoon('rooms', roomId, () => this.rooms.get(roomId))
  }
}

export const rooms = new RoomStore()
