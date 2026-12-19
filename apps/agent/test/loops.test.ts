import { describe, expect, it } from 'vitest'
import { CONTEXT, continuation, findQuote, noteKey, pace, rejectNote, REVISE, revisableNotes, tooShort } from '../src/loops/highlighter.ts'
import { usageFields } from '../src/log.ts'
import { failureReason } from '../src/loops/model.ts'
import { checkSummary } from '../src/loops/notes-writer.ts'
import { CHUNK, newestFirstFit, selectionBlock, today, transcriptParts } from '../src/loops/transcript.ts'
import { makeRoom, seg } from './helpers.ts'

describe('the notes writer’s output is checked before anyone sees it', () => {
  const raw = (over = {}) => ({ summary: '  We picked the queue.  ', topics: [], decisions: [], actions: [], openQuestions: [], ...over })

  it('drops segment ids that aren’t in the transcript, and items left with none', () => {
    const { content, droppedIds, droppedItems } = checkSummary(
      raw({
        decisions: [
          { text: 'Go with the queue', segmentIds: ['s3', 'seg-99', 'live:Marcus'] },
          { text: 'Ship in March', segmentIds: ['seg-404'] },
        ],
      }),
      makeRoom(),
    )
    expect(content.decisions).toEqual([{ text: 'Go with the queue', segmentIds: ['s3'] }])
    expect(content.summary).toBe('We picked the queue.')
    expect(droppedIds).toBe(3)
    expect(droppedItems).toBe(1)
  })

  it('reads ids written with brackets, merges repeats and trims a trailing period', () => {
    const { content } = checkSummary(
      raw({
        actions: [
          { text: 'Marcus writes the alert.', segmentIds: ['[s2]', 's2'], owner: ' Marcus ', due: '' },
          { text: 'marcus writes the alert', segmentIds: ['s3'] },
        ],
      }),
      makeRoom(),
    )
    expect(content.actions).toEqual([{ text: 'Marcus writes the alert', segmentIds: ['s2'], owner: 'Marcus' }])
  })

  it('caps how many items and ids an item can have', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ text: `Decision ${i}`, segmentIds: ['s1', 's2', 's3', 's1'] }))
    const { content } = checkSummary(raw({ decisions: many }), makeRoom())
    expect(content.decisions).toHaveLength(25)
    expect(content.decisions[0].segmentIds).toEqual(['s1', 's2', 's3'])
  })

  it('keeps a topic’s points even when its ids are wrong; drops empty topics and repeated points', () => {
    const { content } = checkSummary(
      raw({
        topics: [
          { title: 'Payments queue.', points: ['The app calls payments directly today.', ' The queue takes a week to build. '], segmentIds: ['s2', 'seg-99'] },
          { title: 'Made-up ids', points: ['Support needs a brief before launch.'], segmentIds: ['seg-404'] },
          { title: 'Empty', points: [], segmentIds: ['s1'] },
          { title: 'Repeat', points: ['the app calls payments directly today'], segmentIds: ['s1'] },
        ],
      }),
      makeRoom(),
    )
    expect(content.topics).toEqual([
      { title: 'Payments queue', points: ['The app calls payments directly today.', 'The queue takes a week to build.'], segmentIds: ['s2'] },
      { title: 'Made-up ids', points: ['Support needs a brief before launch.'], segmentIds: [] },
    ])
  })

  it('reads a summary written before topics existed', () => {
    const { summary: _s, topics: _t, ...rest } = raw()
    expect(checkSummary({ summary: 'Old', ...rest }, makeRoom()).content.topics).toEqual([])
  })
})

describe('the highlighter', () => {
  it('sees 40 lines of context and may revise notes from the last 10', () => {
    expect([CONTEXT, REVISE]).toEqual([40, 10])
  })

  it('may revise only the live, unedited notes from the last few lines before the judged ones', () => {
    const finals = Array.from({ length: REVISE + 2 }, (_, i) => ({ id: `s${i + 1}`, speaker: 'A', text: 'x', startMs: i, final: true }))
    const note = (id: string, segmentId: string, extra = {}) => ({ id, kind: 'idea' as const, text: id, segmentId, quote: '', createdAt: 0, ...extra })
    const last = `s${REVISE + 2}`
    const notes = [note('old', 's1'), note('ok', 's2'), note('ok2', 's5'), note('gone', 's4', { dismissed: true }), note('mine', 's3', { editedText: 'y' }), note('now', last)]
    // judging the last line: the REVISE lines before it are s2 on
    expect(revisableNotes(notes, finals, REVISE + 1).map(n => n.id)).toEqual(['ok', 'ok2'])
  })

  it('tells the model its own pace', () => {
    expect(pace(12, 30 * 60_000)).toMatch(/^Notes so far: 12 in 30 minutes/)
    expect(pace(0, 10_000)).toMatch(/^Notes so far: 0 in 1 minute /)
  })

  it('throws out notes not tied to the sentence, numbers without a figure, and repeats', () => {
    const sentence = 'The tool costs twenty dollars a month for each seat'
    const taken = new Set([noteKey('Windsor pulls Meta ad data')])
    const n = (over = {}) => ({ kind: 'idea' as const, text: 'Seats cost $20 a month', quote: 'twenty dollars a month', ...over })
    expect(rejectNote(n(), sentence, taken)).toBeUndefined()
    expect(rejectNote(n({ quote: '' }), sentence, taken)).toBe('quote')
    expect(rejectNote(n({ quote: 'something never said' }), sentence, taken)).toBe('quote')
    expect(rejectNote(n({ kind: 'number', text: 'Cost of use' }), sentence, taken)).toBe('value')
    expect(rejectNote(n({ kind: 'number', value: '$20' }), sentence, taken)).toBeUndefined()
    expect(rejectNote(n({ text: 'windsor pulls Meta ad-data.' }), sentence, taken)).toBe('repeat')
  })

  it('underlines a revised note across the later sentences it went on into, only with words really said there', () => {
    const lines = [
      ['s0', 'Before the idea started.'],
      ['s1', 'So maybe we retry'],
      ['s2', 'when the payment fails,'],
      ['s3', 'three times and then stop.'],
    ].map(([id, text], i) => ({ id, speaker: 'A', text, startMs: i, final: true }))
    const note = { id: 'n', kind: 'idea' as const, text: 'Retry', segmentId: 's1', quote: 'we retry', createdAt: 0, more: [{ segmentId: 's2', quote: 'when the payment fails' }] }
    const more = continuation(
      note,
      [
        { segmentId: 's3', quote: 'Three times and then stop.' }, // repaired to the exact words
        { segmentId: 's0', quote: 'Before the idea started' }, // before the note: not part of it
        { segmentId: 's1', quote: 'So maybe' }, // its own sentence: that's `quote`, not `more`
        { segmentId: 's3x', quote: 'three' }, // no such line
        { segmentId: 's2', quote: 'something else' }, // not said there: the old words stay
      ],
      lines,
    )
    expect(more).toEqual([
      { segmentId: 's2', quote: 'when the payment fails' },
      { segmentId: 's3', quote: 'three times and then stop' },
    ])
    expect(continuation({ ...note, more: undefined }, [], lines)).toBeUndefined()
  })

  it('underlines the quote as it is in the sentence, or nothing', () => {
    const text = 'Right now the app calls the  payments service directly.'
    expect(findQuote(text, 'the app calls')).toBe('the app calls')
    expect(findQuote(text, '“The App calls the payments service.”')).toBe('the app calls the  payments service')
    expect(findQuote(text, 'something nobody said')).toBe('')
    expect(findQuote(text, '  ')).toBe('')
  })

  it('skips the model for "Yeah." but not for short lines with a figure or the name', () => {
    expect(tooShort(seg('a', 'A', 'Yeah, right.', 0))).toBe(true)
    expect(tooShort(seg('a', 'A', 'About 8 percent', 0))).toBe(false)
    expect(tooShort(seg('a', 'A', 'Claude, draw it', 0))).toBe(false)
    expect(tooShort(seg('a', 'A', 'So that is the plan then', 0))).toBe(false)
  })
})

describe('prompts', () => {
  const finals = (n: number) => Array.from({ length: n }, (_, i) => seg(`s${i}`, 'A', `line ${i}`, i))

  it('whole blocks of the transcript end in the cache marker; the rest comes after it', () => {
    const { whole, latest } = transcriptParts(finals(25), { keep: 400, step: 200 })
    const marked = whole.filter(p => p.providerOptions)
    expect(marked).toHaveLength(1)
    expect(marked[0].text.split('\n')).toHaveLength(CHUNK)
    expect(marked[0].text).toContain('[s19]')
    expect(latest[0].text).toContain('[s24]')
    // a later run with more lines sends the same blocks, byte for byte (so they're read from the cache)
    const again = transcriptParts(finals(29), { keep: 400, step: 200 })
    expect(again.whole.map(p => p.text)).toEqual(whole.map(p => p.text))
  })

  it('a long meeting slides its window in big steps', () => {
    const { whole } = transcriptParts(finals(650), { keep: 400, step: 200 })
    expect(whole[0].text).toContain('the first 200 lines are left out')
    expect(transcriptParts([], { keep: 400, step: 200 }).latest[0].text).toBe('Nobody has said anything yet.')
  })

  it('keeps the newest lines that fit, and says how many are left out', () => {
    expect(newestFirstFit(['aaaa', 'bbbb', 'cccc'], 10, 'notes')).toEqual(['(1 older notes not shown)', 'bbbb', 'cccc'])
  })

  it('bounds what someone selected', () => {
    expect(selectionBlock(undefined)).toBe('')
    const block = selectionBlock(Array.from({ length: 100 }, () => 'x'.repeat(1000)))
    expect(block.length).toBeLessThan(6200)
  })

  it('"Today" is the meeting’s own date when it has one, with the weekday', () => {
    expect(today({ meetingDate: '2026-11-24' })).toBe('Today: 2026-11-24 (Tuesday)')
    expect(today({}, new Date('2026-12-14T09:00:00Z'))).toBe('Today: 2026-12-14 (Monday)')
  })

  it('says why a call failed in words people can read', () => {
    expect(failureReason(new Error('The operation was aborted due to timeout'))).toBe('timed out')
    expect(failureReason(new Error('429 Too Many Requests'))).toBe('rate limited')
    expect(failureReason(new Error('401 invalid x-api-key'))).toBe('API key rejected')
    expect(failureReason(new Error('529 overloaded'))).toBe('Claude is overloaded')
    expect(failureReason('weird')).toBe('unexpected error')
  })
})

describe('the log', () => {
  it('reads cache tokens from either usage shape', () => {
    expect(usageFields({ inputTokens: 100, cachedInputTokens: 60, cacheCreationInputTokens: 10, outputTokens: 5 })).toEqual({
      tokensIn: 100, cacheRead: 60, cacheWrite: 10, tokensOut: 5, reasoning: 0,
    })
    expect(usageFields({ inputTokens: 100, inputTokenDetails: { cacheReadTokens: 50, cacheWriteTokens: 20 }, outputTokens: 5, reasoningTokens: 2 })).toEqual({
      tokensIn: 100, cacheRead: 50, cacheWrite: 20, tokensOut: 5, reasoning: 2,
    })
    expect(usageFields(undefined)).toEqual({ tokensIn: 0, cacheRead: 0, cacheWrite: 0, tokensOut: 0, reasoning: 0 })
  })
})
