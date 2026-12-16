import { defineRailway, preserve, project, service, volume } from 'railway/iac'

/**
 * openroom on Railway: two services from this one repo.
 *
 *   browser ──https──▶ web (Next.js, public domain, team password)
 *                        │  /api/rooms/*  ─┐
 *                        │  /sync/*  (ws) ─┤ private network
 *                        ▼                 ▼
 *                      agent (Mastra API :4111 + tldraw sync :4112, no public domain)
 *                        └─ /data volume: saved meetings and their boards
 *
 * Secrets are not in this file. Set them once after `railway config apply`:
 *   railway variable set --service agent ANTHROPIC_API_KEY=… TEAM_PASSWORD=… \
 *     SESSION_SECRET=$(openssl rand -hex 32) AGENT_TOKEN=$(openssl rand -hex 32) [RECALL_API_KEY=… RECALL_REGION=…]
 *   railway variable set --service web NEXT_PUBLIC_TLDRAW_LICENSE_KEY=…
 * The web service takes TEAM_PASSWORD, SESSION_SECRET and AGENT_TOKEN from the agent by reference.
 * The agent refuses to start in production without the key of the chosen models, TEAM_PASSWORD,
 * SESSION_SECRET and PUBLIC_BOARD_URL (apps/agent/src/env.ts).
 */
export default defineRailway(() => {
  const agent = service('agent', {
    build: 'pnpm --filter @openroom/agent build',
    start: 'pnpm --filter @openroom/agent start',
    healthcheck: '/health',
    // meetings and boards are saved here, so they survive deploys and restarts
    volumeMounts: { '/data': volume('openroom-data', { sizeMB: 1024 }) },
    env: {
      PORT: '4111',
      OPENROOM_DATA_DIR: '/data',
      SYNC_PORT: '4112',
      // listen on the private network (IPv4 + IPv6), not just localhost
      MASTRA_HOST: '::',
      NODE_ENV: 'production',
      // the link the bot posts in the meeting chat
      PUBLIC_BOARD_URL: 'https://${{web.RAILWAY_PUBLIC_DOMAIN}}',
      ANTHROPIC_API_KEY: preserve(),
      OPENAI_API_KEY: preserve(),
      GOOGLE_GENERATIVE_AI_API_KEY: preserve(),
      // one model for all four parts, e.g. openai/gpt-6-luna; empty = Claude
      OPENROOM_MODEL: preserve(),
      TEAM_PASSWORD: preserve(),
      // signs session cookies (shared with web); rotating it signs everyone out
      SESSION_SECRET: preserve(),
      // the web app sends it on every forwarded API call
      AGENT_TOKEN: preserve(),
      OPENROOM_MEETING_BOT: preserve(),
      RECALL_API_KEY: preserve(),
      RECALL_REGION: preserve(),
      VEXA_API_URL: preserve(),
      VEXA_API_KEY: preserve(),
    },
  })

  const web = service('web', {
    build: 'pnpm --filter @openroom/web build',
    start: 'pnpm --filter @openroom/web start',
    healthcheck: '/login',
    env: {
      AGENT_INTERNAL_URL: 'http://${{agent.RAILWAY_PRIVATE_DOMAIN}}:4111',
      SYNC_INTERNAL_URL: 'http://${{agent.RAILWAY_PRIVATE_DOMAIN}}:4112',
      // one password for the whole team, kept on the agent (it also checks the whiteboard socket)
      TEAM_PASSWORD: agent.env.TEAM_PASSWORD,
      SESSION_SECRET: agent.env.SESSION_SECRET,
      AGENT_TOKEN: agent.env.AGENT_TOKEN,
      NEXT_PUBLIC_TLDRAW_LICENSE_KEY: preserve(),
    },
  })

  return project('openroom', { resources: [agent, web] })
})
