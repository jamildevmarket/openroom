import { describe, expect, it } from 'vitest'
import { type Activity, emptyBoard, type Note, type Room, type TranscriptSegment } from '@openroom/shared'
import { buildEntries } from '@/lib/entries'
import { clock, meetingDay, notesByTopic, toMarkdown } from '@/lib/format'
import { reduceRoom } from '@/lib/use-room'

const seg = (id: string, speaker: string, text: string, startMs: number, final = true): TranscriptSegment => ({ id, speaker, text, startMs, final })
const note = (id: string, kind: Note['kind'], text: string, extra: Partial<Note> = {}): Note => ({ id, kind, text, segmentId: 's1', quote: '', createdAt: 0, ...extra })
const activity = (id: string, atMs: number): Activity => ({ id, atMs, text: `did ${id}`, target: 'topic', refs: [] })

const room = (over: Partial<Room> = {}): Room => ({
  id: 'r1',
  title: 'Launch planning',
  source: 'recall',
  status: 'listening',
  rev: 0,
  participants: [],
  segments: [],
  notes: [],
  board: emptyBoard(),
  activity: [],
  createdAt: 0,
  ...over,
})

describe('reduceRoom: the stream of room events in the browser', () => {
  it('nothing until the snapshot; nothing after the room is deleted', () => {
    expect(reduceRoom(null, { type: 'status', status: 'thinking' })).toBeNull()
    const r = reduceRoom(null, { type: 'snapshot', room: room() })
    expect(r?.id).toBe('r1')
    expect(reduceRoom(r, { type: 'deleted' })).toBeNull()
  })

  it('keeps segments in spoken order, revises them in place, and drops an emptied draft', () => {
    let r = room()
    r = reduceRoom(r, { type: 'segment', segment: seg('b', 'A', 'two', 2000) })!
    r = reduceRoom(r, { type: 'segment', segment: seg('a', 'A', 'one', 1000) })!
    r = reduceRoom(r, { type: 'segment', segment: seg('live', 'B', 'dra', 3000, false) })!
    r = reduceRoom(r, { type: 'segment', segment: seg('b', 'A', 'two!', 2000) })!
    expect(r.segments.map(s => s.text)).toEqual(['one', 'two!', 'dra'])
    r = reduceRoom(r, { type: 'segment', segment: seg('live', 'B', '', 3000, false) })!
    expect(r.segments.map(s => s.id)).toEqual(['a', 'b'])
  })

  it('adds and updates notes, and applies every other event', () => {
    const before = room()
    let r = reduceRoom(before, { type: 'note', note: note('n1', 'idea', 'Queue') })!
    r = reduceRoom(r, { type: 'note', note: note('n1', 'idea', 'Queue', { dismissed: true }) })!
    expect(r.notes).toEqual([note('n1', 'idea', 'Queue', { dismissed: true })])
    r = reduceRoom(r, { type: 'status', status: 'drawing' })!
    r = reduceRoom(r, { type: 'notice', notice: 'Waiting in the lobby' })!
    r = reduceRoom(r, { type: 'participants', participants: ['Anna'] })!
    r = reduceRoom(r, { type: 'activity', activity: activity('a1', 0) })!
    r = reduceRoom(r, { type: 'summary', summary: { status: 'writing', startedAt: 1 } })!
    expect(r).toMatchObject({ status: 'drawing', notice: 'Waiting in the lobby', participants: ['Anna'], summary: { status: 'writing' } })
    expect(r.activity).toHaveLength(1)
    // a new object each time (React sees the change); the old one untouched
    expect(before.notes).toEqual([])
  })
})

describe('buildEntries: the transcript with Claude slotted in', () => {
  it('groups lines into speaker turns', () => {
    const entries = buildEntries([seg('1', 'Anna', 'a', 0), seg('2', 'Anna', 'b', 1), seg('3', 'Marcus', 'c', 2), seg('4', 'Anna', 'd', 3)], [])
    expect(entries.map(e => (e.kind === 'turn' ? `${e.speaker}:${e.segments.length}` : e.kind))).toEqual(['Anna:2', 'Marcus:1', 'Anna:1'])
  })

  it('puts Claude’s board changes where they happened, one group per run', () => {
    const entries = buildEntries(
      [seg('1', 'Anna', 'a', 0), seg('2', 'Marcus', 'b', 5000), seg('3', 'Anna', 'c', 9000)],
      [activity('a1', 1), activity('a2', 2), activity('a3', 9001)],
    )
    expect(entries.map(e => (e.kind === 'turn' ? e.id : `act:${e.items.map(i => i.id)}`))).toEqual([
      '1',
      'act:a1,a2',
      '2',
      '3',
      'act:a3',
    ])
  })

  it('skips an emptied live draft', () => {
    expect(buildEntries([seg('live', 'A', '', 0, false)], [])).toEqual([])
  })
})

describe('toMarkdown: the export', () => {
  const base = () =>
    room({
      notes: [
        note('d', 'decision', 'Use the queue'),
        note('a', 'action', 'Write the alert', { owner: 'Marcus', due: 'Friday' }),
        note('q', 'question', 'Who briefs support?', { answer: { text: 'Priya' } }),
        note('i', 'idea', 'Brief support', { editedText: 'Brief support on Monday' }),
        note('x', 'idea', 'Deleted', { dismissed: true }),
        note('n', 'number', 'fail at peak', { value: '8%' }),
      ],
    })

  it('uses the live notes before the summary exists (edited text, no deleted stickies)', () => {
    const md = toMarkdown(base())
    expect(md).toContain('# Launch planning')
    expect(md).toContain('## Decisions\n- Use the queue')
    expect(md).toContain('- [ ] Write the alert (Marcus · Friday)')
    expect(md).toContain('- Who briefs support? → Priya')
    expect(md).toContain('## Key points\n- Brief support on Monday')
    expect(md).toContain('- **8%** fail at peak')
    expect(md).not.toContain('Deleted')
  })

  it('uses the summary once the notes writer is done', () => {
    const r = base()
    r.summary = {
      status: 'ready',
      by: 'anthropic/claude-opus-5-5',
      createdAt: 0,
      summary: 'They chose the queue.',
      topics: [{ title: 'Payments queue', points: ['The app calls payments directly today.', 'A queue takes a week.'], segmentIds: ['s1'] }],
      decisions: [{ text: 'Queue in front of payments', segmentIds: ['s1'] }],
      actions: [{ text: 'Alert on backlog', segmentIds: ['s1'], owner: 'Marcus' }],
      openQuestions: [],
    }
    const md = toMarkdown(r)
    expect(md).toContain('## Summary\nThey chose the queue.')
    expect(md).toContain('## What was discussed\n\n### Payments queue\n- The app calls payments directly today.\n- A queue takes a week.')
    // the topics cover the key points
    expect(md).not.toContain('## Key points')
    expect(md).toContain('- Queue in front of payments')
    expect(md).toContain('- [ ] Alert on backlog (Marcus)')
    expect(md).not.toContain('Use the queue')
  })

  it('writes comparisons as tables and the timeline in order', () => {
    const r = base()
    r.board.comparisons = [{ id: 'c', title: 'Queue or retries', options: [{ label: 'Queue', chosen: true }, { label: 'Retries', chosen: false }], rows: [{ criterion: 'Time', cells: ['week', 'days'] }], segmentIds: [] }]
    r.board.milestones = [{ id: 'm', date: 'Dec 8', order: 20261208, text: 'Review', owner: 'Priya' }]
    const md = toMarkdown(r)
    expect(md).toContain('| | **Queue** ✓ | Retries |\n|---|---|---|\n| Time | week | days |')
    expect(md).toContain('- **Dec 8**: Review (Priya)')
  })
})

describe('notesByTopic: the Notes view', () => {
  it('puts each note under the topic it was said in; notes before the first topic go with it', () => {
    const segments = [seg('s1', 'A', 'x', 0), seg('s2', 'A', 'x', 200_000), seg('s3', 'A', 'x', 400_000)]
    const topics = [
      { id: 'a', title: 'A', gist: '', startMs: 100_000 },
      { id: 'b', title: 'B', gist: '', startMs: 300_000 },
    ]
    const notes = [note('n1', 'idea', 'early'), note('n2', 'idea', 'mid', { segmentId: 's2' }), note('n3', 'idea', 'late', { segmentId: 's3' })]
    expect(notesByTopic(notes, topics, segments).map(g => [g.topic?.id, g.notes.map(n => n.id)])).toEqual([
      ['a', ['n1', 'n2']],
      ['b', ['n3']],
    ])
    expect(notesByTopic(notes, [], segments).map(g => [g.topic, g.notes.length])).toEqual([[undefined, 3]])
  })
})

describe('clock', () => {
  it.each([
    [0, '0:00'],
    [83_000, '1:23'],
    [3_723_000, '1:02:03'],
    [-5, '0:00'],
  ])('%i → %s', (ms, text) => {
    expect(clock(ms)).toBe(text)
  })
})

describe('meetingDay', () => {
  it('is an older replay’s own day, else the day it started', () => {
    const created = new Date(2026, 11, 14, 10).getTime()
    expect(meetingDay({ createdAt: created, meetingDate: '2026-11-24' }).toDateString()).toBe(new Date(2026, 10, 24).toDateString())
    expect(meetingDay({ createdAt: created }).toDateString()).toBe(new Date(2026, 11, 14).toDateString())
  })
})
