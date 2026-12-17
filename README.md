# openroom

openroom puts Claude in your Google Meet call. A bot joins the call and posts one link in the chat. Everyone opens it and sees the live transcript next to a shared whiteboard ([tldraw](https://tldraw.dev)) that fills up as people talk:

- **Notes**: sticky notes for ideas, decisions, action items (with owner and due date), open questions and key numbers. One column per agenda topic, each signed with who said it. A question gets marked answered when someone answers it.
- **Diagram**: how the thing you're discussing works, redrawn as the plan changes.
- **Options**: alternatives side by side, with the criteria people mentioned and the chosen one marked.
- **Timeline**: every date and deadline that came up.
- **"Claude, sort these…"**: Claude sorts notes into labelled columns in a new frame, and they fly there.
- **Claude tab**: Claude chimes in as a teammate with a risk, a looked-up fact, or an answer when you ask.
- **Notes tab**: after the call, a summary with decisions, action items and open questions. Export it as Markdown.

The whiteboard is multiplayer ([tldraw sync](https://tldraw.dev/docs/sync)). Claude is one more collaborator on it, with its own cursor and name. Move, edit or delete anything: Claude never moves what you moved or brings back what you deleted. Select anything and **Ask Claude about this**.

Everything links back to the words it came from. Hover a note and its sentence lights up in the transcript.

![The whiteboard after a replayed planning call](docs/board.png)

!["Claude, sort these from easiest to hardest"](docs/board-sort.png)

## How it works

```
Google Meet
   │  a Recall.ai bot joins the call and streams each line it hears,
   │  or (no bot) a browser streams this device's audio → Deepgram
   ▼
apps/agent: one Mastra server, one room per meeting
   │
   ├─ highlighter    Haiku, every finished sentence      → notes
   ├─ board agent    Opus + board tools, every ~25 s,    → topics, diagram, options,
   │                 or right away when addressed          timeline, sorted frames
   ├─ teammate       Opus + web search, every ~40 s,     → Claude tab
   │                 or right away when asked
   └─ notes writer   Opus, once when the meeting ends    → summary in the Notes tab
   │
   ├─ SSE updates stream  /rooms/:id/events ─────────────┐  transcript, notes,
   │                                                     │  Notes tab, Claude tab
   └─ tldraw sync room (ws :4112) ◄──► Claude, a real ───┤  the board, with
                                       sync client       │  Claude's cursor
                                       with a cursor     ▼
                                apps/web (Next.js): the only thing browsers talk to
```

Each meeting is a room. The room store keeps the transcript, the notes and the board, and saves them to disk. The board agent edits the board through the same small set of operations every time (`board-ops.ts`). Claude's canvas client turns the board into tldraw shapes and draws them like a person would, so everyone sees it happen.

### Where things live

| Path | What it is |
| --- | --- |
| `apps/agent/src/room/controller.ts` | One meeting: the meeting source, the four loops, asks, ending the meeting |
| `apps/agent/src/room/store.ts` | The rooms: state, the status a meeting can be in, the event stream, saving |
| `apps/agent/src/room/board-ops.ts` | Everything the board agent can do to the board. The Mastra tools and the recorded replay both go through it |
| `apps/agent/src/room/layout.ts` | Lays out the diagram: left to right, wrapping into rows |
| `apps/agent/src/room/persist.ts` | Meetings on disk (`rooms/<id>.json`, `canvas/<id>.json`) |
| `apps/agent/src/loops` | The highlighter, the board agent, the teammate, the notes writer, and the prompts they share |
| `apps/agent/src/mastra` | The Mastra server: agents, board tools, HTTP routes, boot and shutdown |
| `apps/agent/src/meeting` | Meeting sources: `recall` (real calls), `vexa` (real calls, self-hosted option), `device` (no bot: a browser's audio, transcribed by Deepgram), `mock` (replays a script) |
| `apps/web/src/lib/capture.ts` | Captures the microphone and the meeting tab's sound in the browser, for `device` meetings |
| `apps/agent/src/canvas` | The shared whiteboard: the tldraw sync server, Claude as a sync client, room → shapes |
| `apps/agent/scripts` | Demo scripts, the recorded agent run for each (`*.agent.json`), and the `eval` and `replay-room` tools |
| `apps/web/src/components/room` | The room page: transcript panel, Notes tab, Claude tab, header |
| `apps/web/src/components/room/whiteboard` | The board in the browser |
| `packages/shared` | Zod schemas for rooms, notes, the board, the events and the summary |

## Run it locally

You need Node 22 and pnpm 11 (`corepack enable` picks the right pnpm).

```bash
pnpm install
cp apps/agent/.env.example apps/agent/.env       # add ANTHROPIC_API_KEY
cp apps/web/.env.example apps/web/.env.local
pnpm dev     # agent API on :4111, whiteboard sync on :4112, web on :3000
```

Open http://localhost:3000. You can join a real call (see below) or replay the demo meeting, `apps/agent/scripts/launch-planning.json`. A replay sends partial lines, then final lines, the way a speech-to-text service does. **3× speed** plays it faster.

A replay has two modes for Claude:

- **Live**: the real loops run and call Claude. Each run is a little different.
- **Recorded**: replays `launch-planning.agent.json`, a recorded run. No model calls, and the board builds up the same way every time. Good for recording a video. Without `ANTHROPIC_API_KEY`, replays always use this mode.

The browser only talks to the web app. `apps/web/next.config.ts` forwards `/api/rooms/*` to the agent and `/sync/*` (the whiteboard socket) to the sync server.

Meetings are saved in `apps/agent/.data` and survive a restart.

### Settings

Every setting is listed, with a comment, in [`apps/agent/.env.example`](apps/agent/.env.example) and [`apps/web/.env.example`](apps/web/.env.example). The agent checks them at boot (`apps/agent/src/env.ts`) and stops with a clear message if one is wrong.

**Agent**

| Variable | What it does |
| --- | --- |
| `OPENROOM_MODEL` | One model for all four parts, e.g. `openai/gpt-6-luna` or `anthropic/claude-sonnet-5-5`. Empty = Claude (Haiku + Opus). The per-part settings below win over it |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` | The key for the provider your models are on: only that one is needed. Without it, replays use the recorded run and real calls can't start |
| `TEAM_PASSWORD` | The one password for the whole team. Empty = no sign-in (local only) |
| `SESSION_SECRET` | Signs the sign-in cookie. Same value on the web app. Changing it signs everyone out |
| `AGENT_TOKEN` | Shared secret the web app sends on every API call. Same value on the web app |
| `PUBLIC_BOARD_URL` | The board's public URL: the link the bot posts, and where Recall sends the transcript |
| `PORT`, `SYNC_PORT` | The HTTP API (4111) and the whiteboard socket (4112) |
| `OPENROOM_DATA_DIR` | Saved meetings, boards, dropped images and per-meeting logs. Default `.data` |
| `OPENROOM_SCRIPTS_DIR` | Where demo scripts live. Default `apps/agent/scripts` |
| `OPENROOM_MEETING_BOT` | `recall` or `vexa`. Empty = whichever one is set up |
| `OPENROOM_SHUTDOWN_BOTS` | What a deploy does to bots in a call: `leave` (default, the meeting ends) or `stay` |
| `RECALL_API_KEY`, `RECALL_REGION` | Recall.ai, and the region your account lives in (default `us-west-2`) |
| `DEEPGRAM_API_KEY`, `DEEPGRAM_API_URL` | Deepgram, for meetings without a bot (**Start without a bot**). `DEEPGRAM_API_URL=wss://api.eu.deepgram.com` keeps the audio in the EU |
| `RECALL_WEBHOOK_URL` | Where Recall posts transcript lines, if not `PUBLIC_BOARD_URL`. Needed when the domain is behind Cloudflare's bot protection, which blocks Recall (HTTP 403) |
| `OPENROOM_TRANSCRIPT_LANGUAGE` | Deepgram language: `multi` (default, languages mixed) or one language such as `ar`, `en`, `tr` |
| `VEXA_API_URL`, `VEXA_API_KEY`, `VEXA_LANGUAGE` | Vexa, and an optional language code |
| `OPENROOM_HIGHLIGHTER_MODEL`, `OPENROOM_HIGHLIGHTER_EFFORT` | Default `anthropic/claude-haiku-5-5`, `low`. Any model below can be `anthropic/…`, `openai/…` or `google/…`; the teammate's web search only works on Anthropic |
| `OPENROOM_BOARD_MODEL`, `OPENROOM_BOARD_EFFORT`, `OPENROOM_BOARD_MS` | Default `anthropic/claude-opus-5-5`, `low`, every 25000 ms |
| `OPENROOM_TEAMMATE_MODEL`, `OPENROOM_TEAMMATE_EFFORT`, `OPENROOM_TEAMMATE_MS` | Default `anthropic/claude-opus-5-5`, `low`, every 40000 ms |
| `OPENROOM_TEAMMATE` | `on` or `off` |
| `OPENROOM_NOTES_WRITER_MODEL`, `OPENROOM_NOTES_WRITER_EFFORT` | Default `anthropic/claude-opus-5-5`, `low` |

Old names still work as fallbacks: `OPENROOM_NOTES_MODEL` and `OPENROOM_NOTES_EFFORT` (now `OPENROOM_HIGHLIGHTER_*`), and `OPENROOM_SLOW_LOOP_MS` (now `OPENROOM_BOARD_MS`).

**Web**

| Variable | What it does |
| --- | --- |
| `AGENT_INTERNAL_URL`, `SYNC_INTERNAL_URL` | Where the agent API and the sync server are. Read at build time: change them, rebuild |
| `TEAM_PASSWORD`, `SESSION_SECRET`, `AGENT_TOKEN` | The same values as on the agent |
| `NEXT_PUBLIC_TLDRAW_LICENSE_KEY` | Needed on any real domain. Read at build time |

## Join a real call

Set `RECALL_API_KEY` (and `RECALL_REGION` if your account isn't in `us-west-2`). In Recall's dashboard, add a Deepgram key under Transcription, in the same region. openroom uses Deepgram Nova-3 with `language: multi`, so English and Russian can mix in one sentence.

Paste a Meet link on the home page and click **Join call**. The bot asks to join as "openroom". Admit it, and it posts the board link in the chat. Recall sends each line to `PUBLIC_BOARD_URL/hooks/recall/<room>`, so that URL must be public: use a tunnel locally, or deploy.

[Vexa](https://github.com/Vexa-ai/vexa) also works (`VEXA_API_URL`, `VEXA_API_KEY`). It's cheaper but slower, and it can't post in the chat: share the board link by hand.

## Without a bot

Set `DEEPGRAM_API_KEY` on the agent. On the home page, click **Start without a bot** (a Meet link is optional). Nothing joins the call: on the board, click **Start capturing**.

- **Meeting tab + mic** (desktop Chrome or Edge): pick the meeting's tab in the share window and turn on **Also share tab audio**. Your microphone and the meeting are sent as two channels, so your lines carry your name and everyone else is told apart by Deepgram as Speaker 1, 2…. Without headphones the microphone hears the meeting too: those copies are dropped.
- **In the room**: the microphone only, for people around one laptop, told apart as Speaker 1, 2….

The audio goes to the agent over the whiteboard socket (`/sync/audio/<room>`), and the agent streams it to Deepgram Nova-3 (`OPENROOM_TRANSCRIPT_LANGUAGE`). One device captures at a time; another can take over. If the capturing tab closes, the meeting keeps going and says nobody is capturing. There is no bot to post in the chat: share the board link yourself, and tell people the meeting is being transcribed.

## Deploy on Railway

openroom is two services from this repo, defined in [`.railway/railway.ts`](.railway/railway.ts):

- **web** is the only public service. It serves the board and forwards the API and the whiteboard socket to the agent over Railway's private network.
- **agent** runs the Mastra API and the sync server. It has no public domain. Its volume is mounted at `/data`.

```bash
railway login
railway init --name openroom        # or: railway link
railway config plan                 # review the two services
railway config apply

railway variable set --service agent ANTHROPIC_API_KEY=… TEAM_PASSWORD=… \
  SESSION_SECRET=$(openssl rand -hex 32) AGENT_TOKEN=$(openssl rand -hex 32) \
  RECALL_API_KEY=… RECALL_REGION=…
railway domain --service web
railway variable set --service web NEXT_PUBLIC_TLDRAW_LICENSE_KEY=…
```

The web service takes `TEAM_PASSWORD`, `SESSION_SECRET` and `AGENT_TOKEN` from the agent by reference. In production the agent won't start without the API key of the models you chose, `TEAM_PASSWORD`, `SESSION_SECRET` and `PUBLIC_BOARD_URL`, and the web app answers 503 without the password and secret. Everyone signs in once with the team password, including people who open the link from the Meet chat.

**tldraw needs a licence key in production.** Without one, the canvas disappears after 5 seconds on a real domain. Get one at [tldraw.dev/pricing](https://tldraw.dev/pricing). The key is tied to your domain, so create the domain first. The key is read at build time: redeploy web after you set it.

**Deploys and crashes.** On a deploy the agent ends live meetings cleanly: bots leave the call, the meeting is marked ended with a notice, and everything is saved before the process exits. With `OPENROOM_SHUTDOWN_BOTS=stay`, bots stay in the call instead, and the new agent picks them up again (lines said during the restart are lost). After a crash, the agent re-attaches to every Recall or Vexa bot that was in a call. Replays can't be picked up again and end with a notice.

**Back up the volume.** Meetings live only on the `/data` volume. Turn on Railway's volume backups for the agent service.

## API

The agent serves these. The browser reaches them as `/api/rooms/…` on the web app, which adds `AGENT_TOKEN`.

| Route | What it does |
| --- | --- |
| `GET /health` | Liveness (Mastra's own, no token) |
| `GET /ready` | Sync socket bound, data folder writable, API key set. 503 with the failing check otherwise |
| `POST /rooms` | Start a meeting: `{ source: "recall" \| "vexa" \| "device" \| "mock", meetingUrl?, title?, script?, speed?, agent?: "live" \| "scripted" }` → `{ id, url }` |
| `GET /rooms` | Every meeting, newest first |
| `GET /rooms/:id` | The room: transcript, notes, board, Claude tab, summary |
| `DELETE /rooms/:id` | Delete an ended meeting, its board and its images |
| `GET /rooms/:id/events` | Server-Sent Events: `snapshot`, then `segment`, `note`, `board`, `activity`, `suggestion`, `teammate`, `status`, `notice`, `participants`, `summary`, `deleted` |
| `POST /rooms/:id/ask` | Ask Claude: `{ text, from?, selection?, to?: "board" \| "teammate" }`. Without `to`, the highlighter decides who takes it. 429 when too many asks are waiting |
| `POST /rooms/:id/end` | End the meeting now. Claude makes a last pass over the board, then the notes writer runs |
| `POST /rooms/:id/assets` | An image dropped on the board (raw body, up to 5 MB: png, jpeg, gif, webp) → `{ file }` |
| `GET /rooms/:id/assets/:file` | That image |
| `POST /recall/:id` | Recall's transcript webhook, reached through the web app's `/hooks/recall/:id`. Checked with a token in the URL, not `AGENT_TOKEN` |

## Cost

Estimates from one run of `pnpm eval` (a 3-minute scripted meeting) at list prices on 2026-11: Opus 5.5 is $4 in / $20 out per million tokens ($0.20 for cache reads), Haiku 5.5 is $0.10 / $0.50.

| Loop | Per run | Per hour of meeting |
| --- | --- | --- |
| Highlighter (Haiku) | ~$0.0002 per sentence | ~$0.10 |
| Board agent (Opus) | ~$0.07 | up to ~$9 (it runs only when there's new speech) |
| Teammate (Opus) | ~$0.05 | up to ~$4.50 (`OPENROOM_TEAMMATE=off` turns it off) |
| Notes writer (Opus) | ~$0.03 for 3 minutes, more for a long call | once per meeting |

The transcript is sent in cached blocks, so most input tokens are cheap cache reads. Recall bills per bot hour on top. To spend less, set `OPENROOM_BOARD_MODEL=anthropic/claude-sonnet-5-5`, or raise `OPENROOM_BOARD_MS`.

## Develop

```bash
pnpm test         # vitest: all packages, about 5 seconds, no model calls
pnpm lint         # Biome (lint only)
pnpm typecheck
pnpm build
```

CI (`.github/workflows/ci.yml`) runs install, typecheck, lint and test on every push and pull request.

**Eval.** `pnpm --filter @openroom/agent eval` plays the demo meeting twice through a real agent server: once with the recorded run, as the reference, and once with the live loops at 3× speed. It prints a table: notes by kind, action owners found, topics, duplicate decisions, timeline dates, and what the live run cost (from the room's log). It needs `ANTHROPIC_API_KEY` and spends about $0.35. It starts its own server on ports 4511/4512; pass `--url` to use one you started.

**Replay a real meeting.** `pnpm --filter @openroom/agent replay-room <roomId>` turns a saved meeting into a demo script with its real pauses, in `apps/agent/scripts/local/` (gitignored: real meetings never go in the repo). Replay it with `POST /rooms { "source": "mock", "script": "<name>", "agent": "live" }`.

**Logs.** Every model call is one JSON line: meeting, loop, model, time, tokens, outcome. They go to stdout and to `<data dir>/logs/<room>.jsonl`. They never contain transcript or board text.

`pnpm dev` in `apps/agent` clears Mastra's cached build of `packages/shared` when it starts. If you change the shared schemas while it runs, restart it.

## License

MIT, see [LICENSE](LICENSE). tldraw has its own licence: it needs a licence key on a real domain (see above).
