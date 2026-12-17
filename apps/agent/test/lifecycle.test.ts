import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, SummaryContent } from '@openroom/shared'
import { type Chunk, deferred, FakeSource, fakeMastra, seg, sourceFactory, toolCall } from './helpers.ts'

// the whiteboard isn't part of these tests (canvas.test.ts has it)
vi.mock('../src/canvas/server.ts', () => ({ openCanvas: vi.fn(), closeCanvas: vi.fn(), retireClaude: vi.fn() }))

const { RoomController } = await import('../src/room/controller.ts')
const { rooms } = await import('../src/room/store.ts')

/** Run timers and promise callbacks forward. */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

const summary: SummaryContent = { summary: 'They chose the queue.', decisions: [{ text: 'Use the queue', segmentIds: ['s1'] }], actions: [], openQuestions: [] }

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
      highlighter: () => ({ results: [{ segmentId: 's1', addressed: 'none', notes: [{ kind: 'decision', text: 'Use the queue', quote: 'go with the queue' }] }] }),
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
        return { results: [{ segmentId: 's1', addressed: 'none', notes: [{ kind: 'decision', text: 'Use the queue', quote: 'queue' }] }] }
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
    expect(m.controller.ask('Draw the flow', 'Anna', undefined, 'board')).toBe('queued')
    await tick()
    expect(m.room.status).toBe('thinking')

    const ending = m.controller.end()
    // nothing new is taken once it's ending
    expect(m.controller.ask('one more thing', 'Anna', undefined, 'teammate')).toBe('ended')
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
    m.controller.ask('Draw it', 'Anna', undefined, 'board')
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
    m.controller.ask('first: draw the flow', 'Anna', undefined, 'board')
    await tick()
    expect(m.controller.ask('second: sort the risks', 'Marcus', undefined, 'board')).toBe('queued')
    expect(m.controller.ask('third: add Dec 8', 'Priya', ['sticky n1 (idea): Apple review'], 'board')).toBe('queued')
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

  it('a typed ask without `to` goes to the agent the highlighter picks', async () => {
    const m = await meeting({ route: call => (call.prompt.includes('draw') ? 'board' : 'teammate') })
    m.controller.ask('please draw the flow', 'Anna')
    m.controller.ask('what is the retry window?', 'Anna')
    await tick()
    expect(m.of('board-agent').map(c => c.prompt.includes('please draw the flow'))).toEqual([true])
    expect(m.of('teammate').map(c => c.prompt.includes('what is the retry window?'))).toEqual([true])
    await m.controller.end()
  })

  it('a sentence said to Claude runs one agent: the one the highlighter says', async () => {
    const m = await meeting({
      highlighter: call => ({
        results: [
          { segmentId: 's1', addressed: call.prompt.includes('s1') ? 'question' : 'none', notes: [] },
          { segmentId: 's2', addressed: 'board', notes: [] },
        ].filter(r => call.prompt.includes(`Judge`) && call.prompt.includes(r.segmentId)),
      }),
      teammate: async function* (call): AsyncIterable<Chunk> {
        const posted = call.options.requestContext?.get('posted') as unknown[]
        posted.push(rooms.addSuggestion(m.room.id, { kind: 'answer', title: 'Five days', text: 'Stripe retries for 3 days.', sources: [], segmentIds: [] }))
        yield toolCall('suggest')
      },
    })
    m.source.say(seg('s1', 'Anna', "Claude, what's Stripe's webhook retry window?", 1000))
    await tick()
    expect(m.of('teammate')).toHaveLength(1)
    expect(m.of('board-agent')).toHaveLength(0)
    // asked out loud: the answer goes in the call's chat too
    expect(m.source.chat.at(-1)).toBe('Claude: Five days. Stripe retries for 3 days.')
    await m.controller.end()
  })

  it('a failed ask is retried twice, then the person is told; the room hears about the trouble', async () => {
    let calls = 0
    const m = await meeting({
      teammate: async function* (): AsyncIterable<Chunk> {
        calls++
        yield { type: 'error', payload: { error: new Error('529 overloaded') } }
      },
    })
    m.controller.ask('what is the retry window?', 'Anna', undefined, 'teammate')
    await tick()
    expect(calls).toBe(1)
    expect(m.room.notice).toBeUndefined()
    await tick(5_000)
    expect(calls).toBe(2)
    expect(m.room.notice).toBe('Claude is having trouble answering (Claude is overloaded)')
    await tick(10_000)
    expect(calls).toBe(3)
    expect(m.room.suggestions).toEqual([expect.objectContaining({ title: 'Couldn’t answer that', askedBy: 'Anna', asked: 'what is the retry window?' })])
    // no more tries
    await tick(60_000)
    expect(calls).toBe(3)
    // the trouble notice goes once the meeting is over
    await m.controller.end()
    expect(m.room.notice).toBeUndefined()
  })

  it('a run that fails after it already posted counts as answered: no retry, no second answer', async () => {
    let calls = 0
    const m = await meeting({
      teammate: async function* (call): AsyncIterable<Chunk> {
        calls++
        // `suggest` posted the answer, then a later step of the same run failed
        const posted = (call.options.requestContext as { get(k: 'posted'): unknown[] }).get('posted')
        posted.push({ title: 'Stripe: 100 req/s', text: 'Default in live mode.', sources: [] })
        yield toolCall('suggest')
        yield { type: 'error', payload: { error: new Error('Invalid `signature` in `thinking` block') } }
      },
    })
    m.controller.ask('what is the rate limit?', 'Anna', undefined, 'teammate')
    await tick()
    await tick(30_000)
    expect(calls).toBe(1)
    expect(m.room.notice).toBeUndefined()
    await m.controller.end()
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
