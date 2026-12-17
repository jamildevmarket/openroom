import { Mastra } from '@mastra/core'
import { env } from '../env.ts'
import { boardAgent } from './agents/board-agent.ts'
import { highlighter } from './agents/highlighter.ts'
import { notesWriter } from './agents/notes-writer.ts'
import { boot } from './boot.ts'
import { requireAgentToken, routes } from './routes.ts'

export const mastra = new Mastra({
  agents: { highlighter, boardAgent, notesWriter },
  server: {
    port: env.PORT,
    // only the web app calls the agent, server to server: no browser origin needs access
    cors: false,
    middleware: [requireAgentToken],
    apiRoutes: routes,
    // boot() handles SIGTERM itself: bots leave the call and saves are flushed before exit
    handleShutdownSignals: false,
  },
})

boot(mastra)
