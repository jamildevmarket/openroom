/**
 * How well do the live agents do on the demo meeting? Plays
 * scripts/launch-planning.json twice through a real agent server: once with the
 * recorded agent run (launch-planning.agent.json, no model calls) as the
 * reference, once with the live agents. Then compares the two boards and adds up
 * what the live run cost from the room's log.
 *
 *   ANTHROPIC_API_KEY=… pnpm --filter @openroom/agent eval [--speed 3] [--url http://localhost:4111 --data-dir …]
 *
 * Without --url it starts its own agent server (`mastra dev`) on PORT/SYNC_PORT
 * (default 4511/4512) with a fresh data folder, and stops it at the end.
 * With --url it uses a server you started; --data-dir is where that server keeps
 * its data, for the cost (logs/<room>.jsonl).
 *
 * Costs are estimates: token counts from the log times the list prices below.
 * One live run costs real money (a few tens of cents at the default models).
 * No dependencies on purpose: plain Node (22.6+ strips the types).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

/**
 * $ per million tokens, Anthropic list prices (checked 2026-11). Cache writes are
 * the 5-minute kind, 1.25 × input. Haiku's price is for prompts under 100K tokens.
 */
const PRICES: Record<string, { in: number; out: number; cacheRead: number; cacheWrite: number }> = {
  'claude-opus-5-5': { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
}

const SCRIPT = 'launch-planning'
const here = path.dirname(fileURLToPath(import.meta.url))
const { values } = parseArgs({
  options: {
    speed: { type: 'string', default: '3' },
    url: { type: 'string' },
    'data-dir': { type: 'string' },
  },
})
const speed = Number(values.speed)

// ── the server ───────────────────────────────────────────────────────────────

type Note = { kind: string; text: string; editedText?: string; owner?: string; dismissed?: boolean }
type Room = {
  id: string
  status: string
  segments: { startMs: number }[]
  notes: Note[]
  board: { topics: unknown[]; milestones: { date: string; order: number; text: string }[]; diagram: { nodes: unknown[] }; comparisons: unknown[] }
  activity: unknown[]
  suggestions: unknown[]
  summary?: { status: string; decisions?: unknown[]; actions?: unknown[] }
}

let server: ChildProcess | undefined
const dataDir = path.resolve(values['data-dir'] ?? (values.url ? path.join(here, '..', '.data') : mkdtempSync(path.join(tmpdir(), 'openroom-eval-'))))
mkdirSync(dataDir, { recursive: true })
const url = values.url ?? `http://localhost:${process.env.PORT ?? 4511}`

async function startServer() {
  const port = new URL(url).port
  const out = createWriteStream(path.join(dataDir, 'server.log'))
  server = spawn(path.join(here, '..', 'node_modules', '.bin', 'mastra'), ['dev'], {
    cwd: path.join(here, '..'),
    env: { ...process.env, PORT: port, SYNC_PORT: process.env.SYNC_PORT ?? '4512', OPENROOM_DATA_DIR: dataDir, AGENT_TOKEN: '' },
    detached: true, // its own process group, so stopping it stops everything it started
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stdout?.pipe(out)
  server.stderr?.pipe(out)
  for (let i = 0; i < 180; i++) {
    const ready = await fetch(`${url}/ready`).catch(() => undefined)
    if (ready?.ok) return
    if (ready?.status === 503) {
      const body = (await ready.json()) as Record<string, boolean>
      if (body.sync && body.storage && !body.modelKeys) throw new Error('No API key for the configured models: the live run needs one')
    }
    await sleep(1000)
  }
  throw new Error(`The agent server didn't start; see ${path.join(dataDir, 'server.log')}`)
}

function stopServer() {
  if (server?.pid) {
    try {
      process.kill(-server.pid, 'SIGTERM')
    } catch {}
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${url}${route}`, {
    method,
    headers: { 'content-type': 'application/json', ...(process.env.AGENT_TOKEN ? { 'x-openroom-agent-token': process.env.AGENT_TOKEN } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}

/** Play the script and wait until the meeting has ended and the notes writer is done. */
async function play(agent: 'scripted' | 'live', speed: number): Promise<Room> {
  const { id } = await api<{ id: string }>('POST', '/rooms', { source: 'mock', script: SCRIPT, agent, speed, title: `eval: ${agent}` })
  const t0 = Date.now()
  while (Date.now() - t0 < 15 * 60_000) {
    await sleep(2000)
    const room = await api<Room>('GET', `/rooms/${id}`)
    if (room.status === 'ended' && room.summary?.status !== 'writing') return room
    process.stdout.write('.')
  }
  throw new Error(`room ${id} didn't finish in 15 minutes`)
}

// ── the scores ───────────────────────────────────────────────────────────────

const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? [])
function similar(a: string, b: string) {
  const x = words(a)
  const y = words(b)
  const shared = [...x].filter(w => y.has(w)).length
  return shared / Math.max(1, Math.min(x.size, y.size))
}

function score(room: Room) {
  const notes = room.notes.filter(n => !n.dismissed)
  const kinds = ['idea', 'decision', 'action', 'question', 'number']
  const decisions = notes.filter(n => n.kind === 'decision').map(n => n.editedText ?? n.text)
  let duplicates = 0
  for (let i = 0; i < decisions.length; i++) {
    for (let j = i + 1; j < decisions.length; j++) if (similar(decisions[i], decisions[j]) >= 0.6) duplicates++
  }
  return {
    kinds: Object.fromEntries(kinds.map(k => [k, notes.filter(n => n.kind === k).length])),
    owners: new Set(notes.filter(n => n.kind === 'action' && n.owner).map(n => n.owner!.toLowerCase())),
    topics: room.board.topics.length,
    duplicates,
    milestones: room.board.milestones,
    diagram: room.board.diagram.nodes.length,
    comparisons: room.board.comparisons.length,
    suggestions: room.suggestions.length,
    summary: room.summary?.status === 'ready' ? `${room.summary.decisions?.length ?? 0} decisions, ${room.summary.actions?.length ?? 0} actions` : 'none',
  }
}

type LogLine = { loop: string; model?: string; outcome?: string; tokensIn?: number; cacheRead?: number; cacheWrite?: number; tokensOut?: number }
function cost(roomId: string) {
  const file = path.join(dataDir, 'logs', `${roomId}.jsonl`)
  const lines: LogLine[] = existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    : []
  const byLoop = new Map<string, { calls: number; errors: number; dollars: number; tokens: number }>()
  for (const l of lines) {
    if (!l.model || !l.outcome) continue
    const row = byLoop.get(l.loop) ?? { calls: 0, errors: 0, dollars: 0, tokens: 0 }
    row.calls++
    if (l.outcome !== 'ok') row.errors++
    const price = PRICES[l.model.replace(/^anthropic\//, '')]
    const read = l.cacheRead ?? 0
    const write = l.cacheWrite ?? 0
    // tokensIn counts cache reads and writes too (see usageFields in src/log.ts)
    const fresh = Math.max(0, (l.tokensIn ?? 0) - read - write)
    if (price) row.dollars += (fresh * price.in + read * price.cacheRead + write * price.cacheWrite + (l.tokensOut ?? 0) * price.out) / 1e6
    row.tokens += (l.tokensIn ?? 0) + (l.tokensOut ?? 0)
    byLoop.set(l.loop, row)
  }
  return byLoop
}

function table(rows: string[][]) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)))
  for (const [k, r] of rows.entries()) {
    console.log(r.map((c, i) => c.padEnd(widths[i])).join('  '))
    if (k === 0) console.log(widths.map(w => '─'.repeat(w)).join('  '))
  }
}

// ── run ──────────────────────────────────────────────────────────────────────

async function main() {
  if (!values.url) {
    console.log(`Starting an agent server on ${url} (data in ${dataDir}) …`)
    await startServer()
  }
  process.stdout.write('Recorded run (the reference) ')
  const recorded = await play('scripted', 50)
  process.stdout.write(`\nLive run at ${speed}× `)
  const t0 = Date.now()
  const live = await play('live', speed)
  console.log(` ${Math.round((Date.now() - t0) / 1000)} s\n`)

  const a = score(recorded)
  const b = score(live)
  const found = [...a.owners].filter(o => b.owners.has(o))
  const dates = (s: typeof a) => s.milestones.map(m => m.date).join(', ') || '–'
  const sameDates = a.milestones.filter(m => b.milestones.some(n => n.order === m.order)).length
  const kinds = Object.keys(a.kinds)
  table([
    ['', 'recorded', 'live'],
    ...kinds.map(k => [`${k} notes`, String(a.kinds[k]), String(b.kinds[k])]),
    ['action owners', [...a.owners].join(', ') || '–', `${[...b.owners].join(', ') || '–'} (${found.length}/${a.owners.size} found)`],
    ['topics', String(a.topics), String(b.topics)],
    ['duplicate decisions', String(a.duplicates), String(b.duplicates)],
    ['timeline dates', dates(a), `${dates(b)} (${sameDates}/${a.milestones.length} same days)`],
    ['diagram nodes', String(a.diagram), String(b.diagram)],
    ['comparisons', String(a.comparisons), String(b.comparisons)],
    ['teammate posts', String(a.suggestions), String(b.suggestions)],
    ['summary', a.summary, b.summary],
  ])

  const spend = cost(live.id)
  console.log('\nLive run cost (estimate)')
  const rows = [...spend.entries()].map(([loop, r]) => [loop, String(r.calls), String(r.errors), `${Math.round(r.tokens / 1000)}k`, `$${r.dollars.toFixed(3)}`])
  const total = [...spend.values()].reduce((s, r) => s + r.dollars, 0)
  table([['loop', 'calls', 'errors', 'tokens', 'cost'], ...rows, ['total', '', '', '', `$${total.toFixed(3)}`]])
  const talkMin = (live.segments.at(-1)?.startMs ?? 0) / 60_000
  console.log(
    `\n${talkMin.toFixed(1)} min of talk played at ${speed}x. The board agent and the teammate run on a wall clock`,
    `(every ~25 s / ~40 s), so a real call of the same length makes about ${speed}x more of their runs.`,
  )
}

main()
  .catch(err => {
    console.error(`\n${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  })
  .finally(stopServer)
