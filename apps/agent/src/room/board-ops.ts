import { z } from 'zod'
import { DiagramNodeKind, type ActivityTarget, type Note, type Room } from '@openroom/shared'

/**
 * Everything the board agent can do to the board, in one place. The Mastra
 * tools (mastra/tools/board-tools.ts) go through these ops.
 *
 * Each op checks its input against the room first (unknown notes, nodes or
 * transcript lines are an error the model reads and can fix), then mutates the
 * room and returns a one-line description that shows up in the transcript as
 * Claude's activity ("Added Payment queue to the diagram"). Nothing changes
 * when an op throws.
 *
 * Ops that cite where something was said take transcript segment ids. A
 * request typed on the board has no transcript line, so they take none
 * explicitly: an empty list, or null for a single id. Never a made-up id.
 */

export type OpResult = { text: string; target: ActivityTarget; refs?: string[]; notes?: Note[] } | null
type Op<S extends z.ZodTypeAny> = {
  description: string
  input: S
  apply: (room: Room, input: z.infer<S>, nowMs: number) => OpResult
}
const op = <S extends z.ZodTypeAny>(o: Op<S>) => o

const kebab = z.string().regex(/^[a-z0-9-]+$/, 'kebab-case id')

/**
 * Throw unless every id is a final transcript segment of the room. `op` names
 * the tool in the message, so the model knows what to fix.
 */
function checkSegments(room: Room, op: string, ids: (string | null | undefined)[]) {
  const known = new Set(room.segments.filter(s => s.final).map(s => s.id))
  const unknown = [...new Set(ids.filter((id): id is string => typeof id === 'string' && !known.has(id)))]
  if (!unknown.length) return
  throw new Error(
    `${op}: ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not in the transcript. Use segment ids from the transcript, or none (an empty list, or null) when it came from a typed request.`,
  )
}

/** Where the newest final segment starts: when the board agent names no segment, that's the sentence it is reacting to. */
const lastFinalStart = (room: Room, nowMs: number) => room.segments.findLast(s => s.final)?.startMs ?? nowMs

export const boardOps = {
  set_topic: op({
    description:
      'Say what the meeting is discussing now; it shows as the current agenda item, and each agenda item gets its own column of stickies. Pass the id of an existing topic to update it: refresh its gist as the discussion moves, rename it if the title was off, or mark it current again when people come back to it. A new id starts a new agenda item, so start one only when the conversation has really moved on; a near-duplicate title splits the stickies over two columns.',
    input: z.object({
      id: kebab.optional().describe('e.g. "release-timeline". Reuse an id from the board\'s topics to update that topic; a new id starts a new one'),
      title: z.string().describe('2–5 words, e.g. "Payments timeouts"'),
      gist: z.string().describe('One sentence, max ~20 words: where the conversation is on this topic right now'),
      startSegmentId: z
        .string()
        .optional()
        .describe('For a new topic: the transcript segment where it started, so stickies from that sentence on land under it'),
    }),
    apply: (room, { id, title, gist, startSegmentId }, nowMs) => {
      const board = room.board
      const topics = board.topics
      const current = topics.find(t => t.id === board.currentTopicId) ?? topics.at(-1)
      // the topic with that id; else the current one if the title matches (a made-up id for the
      // same topic); without an id, any topic with that title; else it's a new one
      const same = (t: { title: string }) => t.title.trim().toLowerCase() === title.trim().toLowerCase()
      const existing =
        (id && topics.find(t => t.id === id)) || (current && same(current) ? current : undefined) || (!id ? topics.find(same) : undefined)
      if (existing) {
        const renamed = existing.title !== title
        const returned = existing !== current
        if (!renamed && !returned && existing.gist === gist) return null
        const before = existing.title
        existing.title = title
        existing.gist = gist
        board.currentTopicId = existing.id
        const text = returned ? `Back to “${title}”` : renamed ? `Renamed “${before}” to “${title}”` : `Updated the summary of “${title}”`
        return { text, target: 'topic', refs: [existing.id] }
      }
      // a topic starts where it was first said, not when the board agent got to it, so the
      // sticky from that very sentence goes in its column (canvas/plan.ts sorts by startMs)
      const segment = startSegmentId ? room.segments.find(s => s.id === startSegmentId && s.final) : undefined
      if (startSegmentId && !segment) {
        throw new Error(`set_topic: ${startSegmentId} is not a transcript segment. Use a segment id from the transcript, or leave startSegmentId out.`)
      }
      const startMs = segment ? segment.startMs : lastFinalStart(room, nowMs)
      let newId = id ?? `topic-${topics.length + 1}`
      for (let n = topics.length + 2; topics.some(t => t.id === newId); n++) newId = `topic-${n}`
      topics.push({ id: newId, title, gist, startMs, ...(segment ? { segmentId: segment.id } : {}) })
      topics.sort((a, b) => a.startMs - b.startMs)
      board.currentTopicId = newId
      return { text: topics.length === 1 ? `Started the agenda with “${title}”` : `Moved on to “${title}”`, target: 'topic', refs: [newId] }
    },
  }),

  remove_topic: op({
    description: 'Take a topic off the agenda when it was wrong or a duplicate; its stickies move to the topic before it.',
    input: z.object({ id: z.string().describe('id of an existing topic') }),
    apply: (room, { id }) => {
      const board = room.board
      const topic = board.topics.find(t => t.id === id)
      if (!topic) throw new Error(`remove_topic: no topic ${id} on the agenda. Use an id from the board's topics.`)
      board.topics = board.topics.filter(t => t.id !== id)
      if (board.currentTopicId === id) board.currentTopicId = board.topics.at(-1)?.id
      return { text: `Took “${topic.title}” off the agenda`, target: 'topic' }
    },
  }),

  group_notes: op({
    description:
      'Sort sticky notes into labelled columns inside a titled frame. Use it when someone asks to sort, rank, group or cluster stickies, or when a brainstorm has produced 5 or more ideas that clearly fall into groups. Use only note ids from the notes list, each in one column only. Reuse a cluster id to re-sort it. A note can only be in one cluster, so sorting it here takes it out of any other.',
    input: z.object({
      id: kebab.describe('e.g. "launch-risks"'),
      title: z.string().describe('3–6 words, e.g. "Launch risks, easiest first"'),
      columns: z
        .array(z.object({ label: z.string().describe('1–3 words'), noteIds: z.array(z.string()) }))
        .min(1)
        .max(5),
    }),
    apply: (room, cluster) => {
      // check everything before changing anything, so "Sorted…" is only ever said when it's true
      const onBoard = new Set(room.notes.filter(note => !note.dismissed).map(note => note.id))
      const ids = cluster.columns.flatMap(column => column.noteIds)
      const unknown = [...new Set(ids.filter(id => !onBoard.has(id)))]
      if (unknown.length) {
        throw new Error(`group_notes: ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not on the board (unknown or deleted). Use ids from the notes list.`)
      }
      const twice = ids.filter((id, i) => ids.indexOf(id) !== i)
      if (twice.length) throw new Error(`group_notes: ${[...new Set(twice)].join(', ')} appear in more than one column. Put each note in one column.`)
      const placed = new Set(ids)
      if (!placed.size) throw new Error('group_notes: every column is empty. Put at least one note id in a column.')
      // a note lives in one cluster: take it out of the others
      const others = room.board.clusters
        .filter(other => other.id !== cluster.id)
        .map(other => ({ ...other, columns: other.columns.map(col => ({ ...col, noteIds: col.noteIds.filter(id => !placed.has(id)) })) }))
        .filter(other => other.columns.some(col => col.noteIds.length))
      const existed = room.board.clusters.some(other => other.id === cluster.id)
      room.board.clusters = [...others, cluster]
      return {
        text: `${existed ? 'Re-sorted' : 'Sorted'} ${placed.size} notes into ${cluster.columns.map(column => column.label).join(' · ')}`,
        target: 'cluster',
        refs: [cluster.id],
      }
    },
  }),

  remove_cluster: op({
    description: 'Put the notes of a cluster back in the main notes frame, when the sorting is no longer useful.',
    input: z.object({ id: z.string().describe('id of an existing cluster') }),
    apply: (room, { id }) => {
      const before = room.board.clusters.length
      room.board.clusters = room.board.clusters.filter(cluster => cluster.id !== id)
      return before === room.board.clusters.length ? null : { text: 'Put the sorted notes back', target: 'cluster', refs: [id] }
    },
  }),

  upsert_node: op({
    description:
      'Add a node to the meeting\'s one diagram, or update one. Draw a diagram when people talk about how something works or flows: systems and how they talk, the steps of a process, who hands off to whom; most meetings need none. Positions are laid out automatically (steps flow left to right), so only say what the node is. Each box is 200×84 px, about 22 characters per line, so a label longer than the limits below spills out of its box. Ids are short kebab-case names of the thing ("payments-service"); reuse an id to edit that node.',
    input: z.object({
      id: kebab,
      label: z.string().describe('2–4 words, the words people used; must fit on one line of the box'),
      kind: DiagramNodeKind.describe(
        'step = a step in a process, service = a system/component, store = a database/queue/storage, person = a person or team, external = a third party, decision = a choice point, risk = a known problem',
      ),
      detail: z.string().optional().describe('Optional 2–6 words under the label, e.g. "40% of timeouts"; one line'),
      segmentIds: z
        .array(z.string())
        .describe('Transcript segment ids that support this node; empty when it came only from a typed request'),
    }),
    apply: (room, node) => {
      checkSegments(room, 'upsert_node', node.segmentIds)
      const nodes = room.board.diagram.nodes
      const i = nodes.findIndex(existing => existing.id === node.id)
      if (i === -1) {
        nodes.push(node)
        return { text: `Added ${node.label} to the diagram`, target: 'diagram', refs: [node.id] }
      }
      const before = nodes[i]
      nodes[i] = { ...before, ...node }
      if (before.label !== node.label) return { text: `Renamed ${before.label} to ${node.label}`, target: 'diagram', refs: [node.id] }
      if (before.kind !== node.kind && node.kind === 'risk') return { text: `Flagged ${node.label} as a risk`, target: 'diagram', refs: [node.id] }
      return { text: `Updated ${node.label}`, target: 'diagram', refs: [node.id] }
    },
  }),

  connect: op({
    description:
      'Draw an arrow between two different existing diagram nodes (add them with upsert_node first; an unknown id is an error). The same from/to pair again updates its label.',
    input: z.object({
      from: z.string().describe('id of the node the arrow starts at'),
      to: z.string().describe('id of the node the arrow points to'),
      label: z.string().optional().describe('1–2 words, e.g. "calls", "enqueue", "then"'),
    }),
    apply: (room, { from, to, label }) => {
      const { nodes, edges } = room.board.diagram
      if (from === to) throw new Error(`connect: an arrow needs two different nodes, but from and to are both "${from}"`)
      const start = nodes.find(node => node.id === from)
      const end = nodes.find(node => node.id === to)
      if (!start || !end) throw new Error(`connect: unknown node ${!start ? from : to}`)
      const id = `${from}->${to}`
      const existing = edges.find(edge => edge.id === id)
      if (existing) {
        if (existing.label === label) return null
        existing.label = label
        return { text: `Relabelled ${start.label} → ${end.label}`, target: 'diagram', refs: [from, to] }
      }
      edges.push({ id, from, to, label })
      return { text: `Connected ${start.label} → ${end.label}`, target: 'diagram', refs: [from, to] }
    },
  }),

  disconnect: op({
    description: 'Remove the arrow between two diagram nodes (e.g. when a new step goes in between).',
    input: z.object({ from: z.string().describe('node id'), to: z.string().describe('node id') }),
    apply: (room, { from, to }) => {
      const diagram = room.board.diagram
      const before = diagram.edges.length
      diagram.edges = diagram.edges.filter(edge => edge.id !== `${from}->${to}`)
      if (before === diagram.edges.length) return null
      const label = (id: string) => diagram.nodes.find(node => node.id === id)?.label ?? id
      return { text: `Removed the arrow ${label(from)} → ${label(to)}`, target: 'diagram', refs: [from, to] }
    },
  }),

  remove_node: op({
    description: 'Remove a diagram node (and its arrows) that was rejected or is no longer relevant.',
    input: z.object({ id: z.string().describe('id of an existing node') }),
    apply: (room, { id }) => {
      const diagram = room.board.diagram
      const node = diagram.nodes.find(existing => existing.id === id)
      if (!node) return null
      diagram.nodes = diagram.nodes.filter(existing => existing.id !== id)
      diagram.edges = diagram.edges.filter(edge => edge.from !== id && edge.to !== id)
      return { text: `Removed ${node.label} from the diagram`, target: 'diagram' }
    },
  }),

  set_diagram_title: op({
    description: 'Name the diagram (3–6 words), e.g. "New checkout flow".',
    input: z.object({ title: z.string().describe('3–6 words, in the language people speak') }),
    apply: (room, { title }) => {
      if (room.board.diagram.title === title) return null
      room.board.diagram.title = title
      return { text: `Titled the diagram “${title}”`, target: 'diagram' }
    },
  }),

  set_comparison: op({
    description:
      'Create or update a side-by-side comparison when people weigh options against each other. One row per criterion they mentioned, one cell per option. Mark chosen once the group decides.',
    input: z.object({
      id: kebab.describe('e.g. "queue-vs-direct"'),
      title: z.string().describe('3–6 words, e.g. "How checkout talks to payments"'),
      options: z
        .array(z.object({ label: z.string().describe('1–3 words'), chosen: z.boolean().default(false) }))
        .min(2)
        .max(4),
      rows: z
        .array(
          z.object({
            criterion: z.string().describe('1–3 words'),
            cells: z.array(z.string().describe('2–6 words')).describe('exactly one per option, in the same order as options'),
          }),
        )
        .max(6),
      segmentIds: z
        .array(z.string())
        .describe('Transcript segment ids that support this comparison; empty when it came only from a typed request'),
    }).superRefine((cmp, ctx) => {
      // the board draws one column per option: an extra cell would land outside the frame
      cmp.rows.forEach((row, i) => {
        if (row.cells.length === cmp.options.length) return
        ctx.addIssue({
          code: 'custom',
          path: ['rows', i, 'cells'],
          message: `Row "${row.criterion}" has ${row.cells.length} cells but there are ${cmp.options.length} options (${cmp.options.map(option => option.label).join(', ')}). Give exactly one cell per option, in the same order.`,
        })
      })
    }),
    apply: (room, cmp) => {
      checkSegments(room, 'set_comparison', cmp.segmentIds)
      const list = room.board.comparisons
      const i = list.findIndex(existing => existing.id === cmp.id)
      const chosen = cmp.options.find(option => option.chosen)
      if (i === -1) {
        list.push(cmp)
        return { text: `Started comparing ${cmp.options.map(option => option.label).join(' vs ')}`, target: 'comparison', refs: [cmp.id] }
      }
      const wasChosen = list[i].options.find(option => option.chosen)
      list[i] = cmp
      if (chosen && chosen.label !== wasChosen?.label) return { text: `Marked ${chosen.label} as the choice`, target: 'comparison', refs: [cmp.id] }
      return { text: `Updated the comparison “${cmp.title}”`, target: 'comparison', refs: [cmp.id] }
    },
  }),

  remove_comparison: op({
    description: 'Remove a comparison that is no longer relevant.',
    input: z.object({ id: z.string().describe('id of an existing comparison') }),
    apply: (room, { id }) => {
      const before = room.board.comparisons.length
      room.board.comparisons = room.board.comparisons.filter(comparison => comparison.id !== id)
      return before === room.board.comparisons.length ? null : { text: 'Removed a comparison', target: 'comparison' }
    },
  }),

  add_milestone: op({
    description:
      'Put a date or deadline that was mentioned on the timeline (launches, reviews, due dates, "by Thursday"). Reuse the id to update it.',
    input: z.object({
      id: kebab,
      date: z.string().describe('As people said it, short: "Dec 8", "Thursday", "end of Q1"'),
      order: z.number().describe('Sort key yyyymmdd; work out relative dates ("Thursday") from today\'s date in the request'),
      text: z.string().describe('What happens then, 2–6 words'),
      owner: z.string().optional().describe('Who it\'s on, if someone was named'),
      segmentId: z
        .string()
        .nullable()
        .describe('Transcript segment id where the date was mentioned, or null when it came from a typed request'),
    }),
    apply: (room, { segmentId, ...rest }) => {
      checkSegments(room, 'add_milestone', [segmentId])
      const milestone = { ...rest, ...(segmentId ? { segmentId } : {}) }
      const list = room.board.milestones
      const i = list.findIndex(existing => existing.id === milestone.id)
      if (i === -1) list.push(milestone)
      else list[i] = milestone
      list.sort((a, b) => a.order - b.order)
      return { text: `${i === -1 ? 'Added' : 'Moved'} ${milestone.date}: ${milestone.text} on the timeline`, target: 'timeline', refs: [milestone.id] }
    },
  }),

  remove_milestone: op({
    description: 'Remove a milestone that was cancelled or wrong.',
    input: z.object({ id: z.string().describe('id of an existing milestone') }),
    apply: (room, { id }) => {
      const before = room.board.milestones.length
      room.board.milestones = room.board.milestones.filter(milestone => milestone.id !== id)
      return before === room.board.milestones.length ? null : { text: 'Removed a milestone', target: 'timeline' }
    },
  }),

  resolve_question: op({
    description: 'Mark an open question as answered when someone in the call answered it.',
    input: z.object({
      noteId: z.string().describe('id of the open question note'),
      answer: z.string().describe('The answer, max ~12 words'),
      segmentId: z.string().nullable().describe('Segment where it was answered, or null when the answer came from a typed request'),
    }),
    apply: (room, { noteId, answer, segmentId }) => {
      const note = room.notes.find(n => n.id === noteId && n.kind === 'question' && !n.dismissed)
      if (!note) throw new Error(`resolve_question: no open question ${noteId} on the board`)
      checkSegments(room, 'resolve_question', [segmentId])
      note.answer = { text: answer, ...(segmentId ? { segmentId } : {}) }
      return { text: 'Marked a question as answered', target: 'notes', refs: [note.id], notes: [note] }
    },
  }),
} as const

export type BoardOpName = keyof typeof boardOps
export type BoardOpInput<N extends BoardOpName> = z.infer<(typeof boardOps)[N]['input']>
