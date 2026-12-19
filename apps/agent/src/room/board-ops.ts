import { z } from 'zod'
import { DIAGRAM_LIMITS, DiagramNodeKind, type ActivityTarget, type Diagram, type Note, type Room } from '@openroom/shared'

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

/**
 * A new agenda topic must start at least this long after the nearest one: a
 * topic is a subject people spend minutes on, and a 30-second detour stays
 * inside the current topic.
 */
export const MIN_TOPIC_MS = 90_000

/** The diagram an op names. Unknown is an error that says how to start one. */
function diagramOf(room: Room, op: string, id: string): Diagram {
  const diagram = room.board.diagrams.find(d => d.id === id)
  if (diagram) return diagram
  const known = room.board.diagrams.map(d => d.id)
  throw new Error(
    `${op}: there is no diagram ${id}. Start it with set_diagram first${known.length ? `, or use one of: ${known.join(', ')}` : ''}.`,
  )
}

const diagramId = z.string().describe('id of the diagram (start one with set_diagram)')

export const boardOps = {
  set_topic: op({
    description:
      'Say what the meeting is discussing now; it shows as the current agenda item, and the notes said from its start on are grouped under it. Pass the id of an existing topic to update it: refresh its gist as the discussion moves, rename it if the title was off, or mark it current again when people come back to it. A new id starts a new agenda item: only for a new subject people will spend several minutes on (usually 3–8 topics in 40 minutes). A detour or a quick aside stays in the current topic. A new topic within 90 seconds of another is refused.',
    input: z.object({
      id: kebab.optional().describe('e.g. "release-timeline". Reuse an id from the board\'s topics to update that topic; a new id starts a new one'),
      title: z.string().describe('2–5 words, e.g. "Payments timeouts"'),
      gist: z.string().describe('One sentence, max ~20 words: where the conversation is on this topic right now'),
      startSegmentId: z
        .string()
        .optional()
        .describe('For a new topic: the transcript segment where it started, so the notes from that sentence on are grouped under it'),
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
      // note from that very sentence is grouped under it
      const segment = startSegmentId ? room.segments.find(s => s.id === startSegmentId && s.final) : undefined
      if (startSegmentId && !segment) {
        throw new Error(`set_topic: ${startSegmentId} is not a transcript segment. Use a segment id from the transcript, or leave startSegmentId out.`)
      }
      const startMs = segment ? segment.startMs : lastFinalStart(room, nowMs)
      const near = topics.find(t => Math.abs(t.startMs - startMs) < MIN_TOPIC_MS)
      if (near) {
        throw new Error(
          `set_topic: “${near.title}” (${near.id}) started less than 90 seconds from there. A topic is a subject people spend minutes on: update ${near.id} instead (rename it, or refresh its gist), or wait until the new subject has really taken over.`,
        )
      }
      let newId = id ?? `topic-${topics.length + 1}`
      for (let n = topics.length + 2; topics.some(t => t.id === newId); n++) newId = `topic-${n}`
      topics.push({ id: newId, title, gist, startMs, ...(segment ? { segmentId: segment.id } : {}) })
      topics.sort((a, b) => a.startMs - b.startMs)
      board.currentTopicId = newId
      return { text: topics.length === 1 ? `Started the agenda with “${title}”` : `Moved on to “${title}”`, target: 'topic', refs: [newId] }
    },
  }),

  remove_topic: op({
    description: 'Take a topic off the agenda when it was wrong, a duplicate or only a detour; its notes go to the topic before it.',
    input: z.object({ id: z.string().describe('id of an existing topic') }),
    apply: (room, { id }) => {
      const board = room.board
      const topic = board.topics.find(t => t.id === id)
      if (!topic) throw new Error(`remove_topic: no topic ${id} on the agenda. Use an id from the board's topics.`)
      board.topics = board.topics.filter(t => t.id !== id)
      if (board.currentTopicId === id) board.currentTopicId = board.topics.at(-1)?.id
      for (const diagram of board.diagrams) if (diagram.topicId === id) diagram.topicId = undefined
      return { text: `Took “${topic.title}” off the agenda`, target: 'topic' }
    },
  }),

  set_diagram: op({
    description:
      'Start a diagram, or rename one. Draw one only when a picture explains something words don\'t: how a system works, a process the team will follow, who hands off to whom, a choice and where each branch leads. Never for a screen-share walkthrough ("click here, then there"), a list of tools, or setup and troubleshooting steps. Each subject gets its own small diagram (3–6 boxes, at most 8): when the talk moves to a new subject, start a new diagram instead of growing the old one. Most meetings need 0–3 diagrams.',
    input: z.object({
      id: kebab.describe('e.g. "checkout-flow"; reuse it to rename that diagram'),
      title: z.string().describe('3–6 words, in the language people speak, e.g. "New checkout flow"'),
      topicId: z.string().optional().describe('The agenda topic this diagram belongs to (usually the current one)'),
    }),
    apply: (room, { id, title, topicId }) => {
      if (topicId && !room.board.topics.some(t => t.id === topicId)) {
        throw new Error(`set_diagram: no topic ${topicId} on the agenda. Use an id from the board's topics, or leave topicId out.`)
      }
      const diagrams = room.board.diagrams
      const existing = diagrams.find(d => d.id === id)
      if (existing) {
        if (existing.title === title && (topicId === undefined || existing.topicId === topicId)) return null
        const before = existing.title
        existing.title = title
        if (topicId !== undefined) existing.topicId = topicId
        return { text: before === title ? `Moved “${title}” to another topic` : `Renamed the diagram “${before}” to “${title}”`, target: 'diagram', refs: [id] }
      }
      const current = room.board.currentTopicId ?? room.board.topics.at(-1)?.id
      const topic = topicId ?? current
      diagrams.push({ id, title, ...(topic ? { topicId: topic } : {}), nodes: [], edges: [], width: 0, height: 0 })
      return { text: `Started a diagram: “${title}”`, target: 'diagram', refs: [id] }
    },
  }),

  remove_diagram: op({
    description: 'Remove a whole diagram that was a mistake or that the group rejected.',
    input: z.object({ id: z.string().describe('id of an existing diagram') }),
    apply: (room, { id }) => {
      const diagram = room.board.diagrams.find(d => d.id === id)
      if (!diagram) return null
      room.board.diagrams = room.board.diagrams.filter(d => d.id !== id)
      return { text: `Removed the diagram “${diagram.title}”`, target: 'diagram' }
    },
  }),

  upsert_node: op({
    description: `Add a box to a diagram, or update one. Positions are laid out automatically (steps flow along the reading direction), so only say what the box is. A diagram holds at most ${DIAGRAM_LIMITS.nodes} boxes: merge boxes, or start a new diagram for a new subject. A label is at most ${DIAGRAM_LIMITS.label} characters. Ids are short kebab-case names of the thing ("payments-service"); reuse an id to edit that box.`,
    input: z.object({
      diagramId,
      id: kebab,
      label: z.string().describe(`2–4 words, the words people used; at most ${DIAGRAM_LIMITS.label} characters`),
      kind: DiagramNodeKind.describe(
        'step = a step in a process, service = a system/component, store = a database/queue/storage, person = a person or team, external = a third party, decision = a choice point, risk = a known problem',
      ),
      detail: z.string().optional().describe(`Optional 2–6 words under the label, e.g. "40% of timeouts"; at most ${DIAGRAM_LIMITS.detail} characters`),
      segmentIds: z
        .array(z.string())
        .describe('Transcript segment ids that support this node; empty when it came only from a typed request'),
    }),
    apply: (room, { diagramId: did, ...node }) => {
      const diagram = diagramOf(room, 'upsert_node', did)
      checkSegments(room, 'upsert_node', node.segmentIds)
      const label = node.label.trim()
      const detail = node.detail?.trim() || undefined
      if (label.length > DIAGRAM_LIMITS.label) {
        throw new Error(`upsert_node: the label “${label}” is ${label.length} characters; keep it to ${DIAGRAM_LIMITS.label} (2–4 words) and put the rest in detail.`)
      }
      if (detail && detail.length > DIAGRAM_LIMITS.detail) {
        throw new Error(`upsert_node: the detail “${detail}” is ${detail.length} characters; keep it to ${DIAGRAM_LIMITS.detail} (2–6 words).`)
      }
      const next = { ...node, label, ...(detail ? { detail } : {}) }
      const nodes = diagram.nodes
      const i = nodes.findIndex(existing => existing.id === node.id)
      if (i === -1) {
        if (nodes.length >= DIAGRAM_LIMITS.nodes) {
          throw new Error(
            `upsert_node: “${diagram.title}” already has ${nodes.length} boxes, the most a diagram can hold. Merge boxes (remove_node, then update one), or start a new diagram with set_diagram if this is a new subject.`,
          )
        }
        nodes.push(next)
        return { text: `Added ${label} to “${diagram.title}”`, target: 'diagram', refs: [node.id] }
      }
      const before = nodes[i]
      nodes[i] = { ...before, ...next }
      if (before.label !== label) return { text: `Renamed ${before.label} to ${label}`, target: 'diagram', refs: [node.id] }
      if (before.kind !== node.kind && node.kind === 'risk') return { text: `Flagged ${label} as a risk`, target: 'diagram', refs: [node.id] }
      return { text: `Updated ${label}`, target: 'diagram', refs: [node.id] }
    },
  }),

  connect: op({
    description:
      'Draw an arrow between two different boxes of the same diagram (add them with upsert_node first; an unknown id is an error). The same from/to pair again updates its label. Label an arrow only when the words say something ("calls", "pays", "approves"); leave out "then" and other labels that only repeat the arrow.',
    input: z.object({
      diagramId,
      from: z.string().describe('id of the box the arrow starts at'),
      to: z.string().describe('id of the box the arrow points to'),
      label: z.string().optional().describe('1–2 words, e.g. "calls", "enqueue"'),
    }),
    apply: (room, { diagramId: did, from, to, label }) => {
      const diagram = diagramOf(room, 'connect', did)
      const { nodes, edges } = diagram
      if (from === to) throw new Error(`connect: an arrow needs two different nodes, but from and to are both "${from}"`)
      const start = nodes.find(node => node.id === from)
      const end = nodes.find(node => node.id === to)
      if (!start || !end) throw new Error(`connect: “${diagram.title}” has no box ${!start ? from : to}. Add it with upsert_node first.`)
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
    description: 'Remove the arrow between two boxes of a diagram (e.g. when a new step goes in between).',
    input: z.object({ diagramId, from: z.string().describe('box id'), to: z.string().describe('box id') }),
    apply: (room, { diagramId: did, from, to }) => {
      const diagram = diagramOf(room, 'disconnect', did)
      const before = diagram.edges.length
      diagram.edges = diagram.edges.filter(edge => edge.id !== `${from}->${to}`)
      if (before === diagram.edges.length) return null
      const label = (id: string) => diagram.nodes.find(node => node.id === id)?.label ?? id
      return { text: `Removed the arrow ${label(from)} → ${label(to)}`, target: 'diagram', refs: [from, to] }
    },
  }),

  remove_node: op({
    description: 'Remove a box (and its arrows) from a diagram, when it was rejected, is no longer relevant, or to merge it into another.',
    input: z.object({ diagramId, id: z.string().describe('id of an existing box') }),
    apply: (room, { diagramId: did, id }) => {
      const diagram = diagramOf(room, 'remove_node', did)
      const node = diagram.nodes.find(existing => existing.id === id)
      if (!node) return null
      diagram.nodes = diagram.nodes.filter(existing => existing.id !== id)
      diagram.edges = diagram.edges.filter(edge => edge.from !== id && edge.to !== id)
      return { text: `Removed ${node.label} from “${diagram.title}”`, target: 'diagram', refs: [diagram.id] }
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
