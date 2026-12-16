# openroom: one image definition, two targets (agent, web). Used by docker-compose.yml.
FROM node:22-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile

# The Mastra API (:4111) and the tldraw sync socket (:4112). Meetings are saved in /data.
FROM base AS agent
RUN pnpm --filter @openroom/agent build
ENV NODE_ENV=production OPENROOM_DATA_DIR=/data OPENROOM_SCRIPTS_DIR=/app/apps/agent/scripts
EXPOSE 4111 4112
CMD ["pnpm", "--filter", "@openroom/agent", "start"]

# The Next.js app: the only thing browsers talk to. The agent URLs and the tldraw key are read at build time.
FROM base AS web
ARG AGENT_INTERNAL_URL=http://agent:4111
ARG SYNC_INTERNAL_URL=http://agent:4112
ARG NEXT_PUBLIC_TLDRAW_LICENSE_KEY=
ENV AGENT_INTERNAL_URL=$AGENT_INTERNAL_URL SYNC_INTERNAL_URL=$SYNC_INTERNAL_URL \
    NEXT_PUBLIC_TLDRAW_LICENSE_KEY=$NEXT_PUBLIC_TLDRAW_LICENSE_KEY NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @openroom/web build
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
CMD ["pnpm", "--filter", "@openroom/web", "start"]
