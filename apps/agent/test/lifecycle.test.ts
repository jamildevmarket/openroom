import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, SummaryContent } from '@openroom/shared'
import { type Chunk, deferred, FakeSource, fakeMastra, seg, sourceFactory, toolCall } from './helpers.ts'

// the whiteboard isn't part of these tests (canvas.test.ts has it)
vi.mock('../src/canvas/server.ts', () => ({ openCanvas: vi.fn(), closeCanvas: vi.fn(), retireClaude: vi.fn() }))

const { RoomController } = await import('../src/room/controller.ts')
const { rooms } = await import('../src/room/store.ts')

/** Run timers and promise callbacks forward. */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

const summary: SummaryContent = { summary: 'They chose the queue.', topics: [], decisions: [{ text: 'Use the queue', segmentIds: ['s1'] }], actions: [], openQuestions: [] }

/** A live meeting with a fake bot and fake agents, already in the call. */
async function meeting(handlers: Parameters<typeof fakeMastra>[0] = {}) {
  const fake = fakeMastra({ notesWriter: () => summary, ...handlers })
  const room = rooms.create({ title: 'T', source: 'recall', meetingUrl: undefined })
  const statuses: AgentStatus[] = []
  rooms.subscribe(room.id, e => {
    if (e.type === 'status') statuses.push(e.status)
  })
  const source = new FakeSource()
  const controller = new RoomController(fake.mastra, room.id, sourceFactory(source))
  await controller.start()
  await tick()
  return { ...fake, room, source, controller, statuses }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('a meeting', () => {
  it('joins, says hello in the call, and takes notes as people talk', async () => {
    const m = await meeting({
      highlighter: () => ({ results: [{ segmentId: 's1', addressed: false, notes: [{ kind: 'decision', text: 'Use the queue', quote: 'go with the queue' }] }] }),
    })
    expect(m.room.status).toBe('listening')
    expect(m.source.chat[0]).toMatch(new RegExp(`/r/${m.room.id}$`))
    m.source.say(seg('s1', 'Anna', "Okay, let's go with the queue for payments.", 1000))
    await tick()
    expect(m.room.notes).toEqual([expect.objectContaining({ kind: 'decision', text: 'Use the queue', quote: 'go with the queue', segmentId: 's1' })])
    // a revised final line is judged once
    m.source.say(seg('s1', 'Anna', "Okay, let's go with the queue for payments!", 1000))
    m.source.say(seg('s2', 'Anna', 'Yeah.', 2000))
    await tick()
    expect(m.of('highlighter')).toHaveLength(1)
    await m.controller.end()
  })

  it('end() while a board run is in flight: the last pass runs after the highlighter drains, then ended is final', async () => {
    const order: string[] = []
    const gateHighlighter = deferred()
    const gateBoard = deferred()
    let boardRuns = 0
    let finalPassPrompt = ''
    const m = await meeting({
      highlighter: async () => {
        await gateHighlighter.promise
        order.push('highlighter done')
        return { results: [{ segmentId: 's1', addressed: false, notes: [{ kind: 'decision', text: 'Use the queue', quote: 'queue' }] }] }
      },
      board: async function* (call): AsyncIterable<Chunk> {
        const run = ++boardRuns
        order.push(`board run ${run}`)
        if (run === 1) await gateBoard.promise
        if (run === 2) finalPassPrompt = call.prompt
        yield toolCall('set_topic')
        await rooms.applyOp(m.room.id, 'set_topic', { id: `t${run}`, title: `Topic ${run}`, gist: 'g' })
      },
    })
    m.source.say(seg('s1', 'Anna', 'We go with the queue for the payments service.', 1000))
    expect(m.controller.ask('Draw the flow', 'Anna')).toBe('queued')
    await tick()
    expect(m.room.status).toBe('thinking')

    const ending = m.controller.end()
    // nothing new is taken once it's ending
    expect(m.controller.ask('one more thing', 'Anna')).toBe('ended')
    m.source.say(seg('s9', 'Marcus', 'This is said after the end.', 9000))
    await tick()
    expect(m.room.segments.map(s => s.id)).toEqual(['s1'])

    // the board run finishes first: the last pass still waits for the highlighter's note
    gateBoard.resolve()
    await tick()
    expect(order).toEqual(['board run 1'])
    gateHighlighter.resolve()
    await tick()
    await ending

    expect(order).toEqual(['board run 1', 'highlighter done', 'board run 2'])
    // the final pass sees the last note
    expect(finalPassPrompt).toContain('Use the queue')
    expect(m.of('notes-writer')).toHaveLength(1)
    expect(m.room.summary).toMatchObject({ status: 'ready', summary: 'They chose the queue.' })
    expect(m.room.status).toBe('ended')
    expect(m.statuses.at(-1)).toBe('ended')
    expect(m.source.stopped).toBe(1)

    // ended is final: a late write can't bring it back
    const after = m.statuses.length
    expect(rooms.setStatus(m.room.id, 'drawing')).toBe(false)
    rooms.doneWorking(m.room.id)
    expect(m.statuses).toHaveLength(after)
    expect(m.controller.ask('hello?', 'Anna')).toBe('ended')
  })

  it('a board run that hangs past the end can’t change the status or the board when it finally returns', async () => {
    const hang = deferred()
    const m = await meeting({
      board: async function* (): AsyncIterable<Chunk> {
        await hang.promise
        yield toolCall('set_topic')
        await rooms.applyOp(m.room.id, 'set_topic', { id: 'late', title: 'Late', gist: 'g' })
      },
    })
    m.source.say(seg('s1', 'Anna', 'Something worth drawing on the board.', 1000))
    m.controller.ask('Draw it', 'Anna')
    await tick()
    const ending = m.controller.end()
    // the backstops: one for the work in flight, one for the last pass
    await tick(200_000)
    await ending
    expect(m.room.status).toBe('ended')
    const statusesAtEnd = [...m.statuses]

    hang.resolve()
    await tick()
    expect(m.room.status).toBe('ended')
    expect(m.statuses).toEqual(statusesAtEnd)
    expect(m.room.board.topics).toEqual([])
  })

  it('two asks while the board agent is busy are both answered, in order, right after it', async () => {
    const gate = deferred()
    const prompts: string[] = []
    const m = await meeting({
      board: async function* (call): AsyncIterable<Chunk> {
        prompts.push(call.prompt)
        if (prompts.length === 1) await gate.promise
        yield* []
      },
    })
    m.controller.ask('first: draw the flow', 'Anna')
    await tick()
    expect(m.controller.ask('second: sort the risks', 'Marcus')).toBe('queued')
    expect(m.controller.ask('third: add Dec 8', 'Priya', ['sticky n1 (idea): Apple review'])).toBe('queued')
    await tick()
    expect(prompts).toHaveLength(1)
    gate.resolve()
    await tick()
    expect(prompts).toHaveLength(3)
    expect(prompts[0]).toContain('first: draw the flow')
    expect(prompts[1]).toContain('second: sort the risks')
    expect(prompts[2]).toContain('third: add Dec 8')
    expect(prompts[2]).toContain('<selection>')
    await m.controller.end()
  })

  it('a typed ask goes straight to the board agent without a routing call', async () => {
    const m = await meeting()
    expect(m.controller.ask('please draw the flow', 'Anna')).toBe('queued')
    await tick()
    expect(m.of('highlighter')).toHaveLength(0)
    expect(m.of('board-agent').map(c => c.prompt.includes('please draw the flow'))).toEqual([true])
    await m.controller.end()
  })

  it('a half-said idea is noted right away, then revised when the next sentences finish it', async () => {
    const m = await meeting({
      highlighter: call => {
        if (call.prompt.includes('Judge this segment: s1')) {
          return { results: [{ segmentId: 's1', addressed: false, notes: [{ kind: 'idea', text: 'Something about retries', quote: 'retries' }] }] }
        }
        const id = /\[(\w+)\] from s1/.exec(call.prompt)?.[1]
        return {
          results: [{ segmentId: 's2', addressed: false, notes: [] }],
          revisions: id
            ? [
                {
                  noteId: id,
                  kind: 'decision',
                  text: 'Retry payments 3 times',
                  quote: 'we should look at retries',
                  more: [
                    { segmentId: 's2', quote: 'we retry it three times' },
                    { segmentId: 's9', quote: 'a line nobody said' },
                  ],
                },
              ]
            : [],
        }
      },
    })
    m.source.say(seg('s1', 'Anna', 'So I think we should look at retries, like when', 1000))
    await tick()
    const [note] = m.room.notes
    expect(note).toMatchObject({ kind: 'idea', text: 'Something about retries' })
    m.source.say(seg('s2', 'Anna', 'a payment fails we retry it three times and then stop.', 2000))
    await tick()
    // the same sticky, now saying the whole idea; the prompt offered it by id
    expect(m.of('highlighter')[1].prompt).toContain(`[${note.id}] from s1`)
    expect(m.room.notes).toEqual([
      expect.objectContaining({
        id: note.id,
        kind: 'decision',
        text: 'Retry payments 3 times',
        quote: 'we should look at retries',
        segmentId: 's1',
        // underlined in the second sentence too; the made-up one is dropped
        more: [{ segmentId: 's2', quote: 'we retry it three times' }],
      }),
    ])
    await m.controller.end()
  })

  it('a spoken "Claude, …" request reaches the board agent, while unaddressed lines do not', async () => {
    const m = await meeting({
      highlighter: call => ({
        results: [
          { segmentId: 's1', addressed: false, notes: [] },
          { segmentId: 's2', addressed: true, notes: [] },
        ].filter(r => call.prompt.includes('Judge') && call.prompt.includes(r.segmentId)),
      }),
    })
    m.source.say(seg('s1', 'Anna', 'We use Claude for the weekly digest.', 1000))
    await tick()
    expect(m.of('board-agent')).toHaveLength(0)
    m.source.say(seg('s2', 'Anna', 'Claude, draw the payments flow.', 2000))
    await tick()
    expect(m.of('board-agent')).toHaveLength(1)
    expect(m.of('board-agent')[0].prompt).toContain('Claude, draw the payments flow.')
    await m.controller.end()
  })

  it('if the highlighter fails, a sentence opening with "Claude, …" still reaches the board agent', async () => {
    const m = await meeting({
      highlighter: () => {
        throw new Error('529 overloaded')
      },
    })
    m.source.say(seg('s1', 'Anna', 'Let us review the timeline next.', 1000))
    await tick()
    expect(m.of('board-agent')).toHaveLength(0)
    m.source.say(seg('s2', 'Anna', 'Hey Claude, sort the stickies by risk.', 2000))
    await tick()
    expect(m.of('board-agent')).toHaveLength(1)
    expect(m.of('board-agent')[0].prompt).toContain('Hey Claude, sort the stickies by risk.')
    await m.controller.end()
  })

  it('a failed board ask is retried twice, then dropped; the room hears about the trouble', async () => {
    let calls = 0
    const m = await meeting({
      board: async function* (): AsyncIterable<Chunk> {
        calls++
        yield { type: 'error', payload: { error: new Error('529 overloaded') } }
      },
    })
    m.controller.ask('draw the flow', 'Anna')
    await tick()
    expect(calls).toBe(1)
    expect(m.room.notice).toBeUndefined()
    await tick(5_000)
    expect(calls).toBe(2)
    expect(m.room.notice).toBe('Claude is having trouble drawing the board (Claude is overloaded)')
    await tick(10_000)
    expect(calls).toBe(3)
    // no more tries
    await tick(60_000)
    expect(calls).toBe(3)
    // the trouble notice goes once the meeting is over
    await m.controller.end()
    expect(m.room.notice).toBeUndefined()
  })

  it('the board agent refreshes on its timer only when there is something new', async () => {
    const m = await meeting()
    await tick(25_000)
    expect(m.of('board-agent')).toHaveLength(0)
    m.source.say(seg('s1', 'Anna', 'The queue goes between the app and payments.', 1000))
    await tick(25_000)
    expect(m.of('board-agent')).toHaveLength(1)
    await tick(25_000)
    expect(m.of('board-agent')).toHaveLength(1)
    await m.controller.end()
  })

  it('a meeting with nothing said ends without a summary', async () => {
    const m = await meeting()
    await m.controller.end()
    expect(m.of('notes-writer')).toHaveLength(0)
    expect(m.room.summary).toBeUndefined()
    expect(m.room.status).toBe('ended')
  })

  it('if the notes writer fails, the meeting still ends and the live notes stay', async () => {
    const m = await meeting({
      notesWriter: () => {
        throw new Error('fetch failed')
      },
    })
    m.source.say(seg('s1', 'Anna', 'We go with the queue for payments then.', 1000))
    await tick()
    await m.controller.end()
    expect(m.room.status).toBe('ended')
    expect(m.room.summary).toBeUndefined()
  })

  it('the bot leaving the call ends the meeting the same way', async () => {
    const m = await meeting()
    m.source.cb.onEnded()
    await tick()
    expect(m.room.status).toBe('ended')
  })
})
