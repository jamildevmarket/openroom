import { describe, expect, it } from 'vitest'
import { missingModelKeys, parseEnv } from '../src/env.ts'

const models = (e: ReturnType<typeof parseEnv>) => [
  e.OPENROOM_HIGHLIGHTER_MODEL,
  e.OPENROOM_BOARD_MODEL,
  e.OPENROOM_TEAMMATE_MODEL,
  e.OPENROOM_NOTES_WRITER_MODEL,
]

describe('choosing the models', () => {
  it('uses Claude by default', () => {
    const e = parseEnv({})
    expect(models(e)).toEqual([
      'anthropic/claude-haiku-5-5',
      'anthropic/claude-opus-5-5',
      'anthropic/claude-opus-5-5',
      'anthropic/claude-opus-5-5',
    ])
    expect(missingModelKeys(e)).toEqual(['ANTHROPIC_API_KEY'])
  })

  it('OPENROOM_MODEL sets all four, and a per-part setting wins over it', () => {
    const e = parseEnv({ OPENROOM_MODEL: 'openai/gpt-6-luna', OPENROOM_BOARD_MODEL: 'openai/gpt-6-sol' })
    expect(models(e)).toEqual(['openai/gpt-6-luna', 'openai/gpt-6-sol', 'openai/gpt-6-luna', 'openai/gpt-6-luna'])
  })

  it('asks only for the keys the chosen models need', () => {
    expect(missingModelKeys(parseEnv({ OPENROOM_MODEL: 'openai/gpt-6-luna' }))).toEqual(['OPENAI_API_KEY'])
    expect(missingModelKeys(parseEnv({ OPENROOM_MODEL: 'openai/gpt-6-luna', OPENAI_API_KEY: 'k' }))).toEqual([])
    expect(
      missingModelKeys(parseEnv({ OPENROOM_MODEL: 'google/gemini-x', OPENROOM_HIGHLIGHTER_MODEL: 'anthropic/claude-haiku-5-5' })),
    ).toEqual(['ANTHROPIC_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'])
  })

  it('refuses to start in production without the chosen provider’s key', () => {
    const prod = { NODE_ENV: 'production', TEAM_PASSWORD: 'p', SESSION_SECRET: 's', PUBLIC_BOARD_URL: 'https://x.dev' }
    expect(() => parseEnv({ ...prod, OPENROOM_MODEL: 'openai/gpt-6-luna' })).toThrow(/OPENAI_API_KEY/)
    expect(() => parseEnv({ ...prod, OPENROOM_MODEL: 'openai/gpt-6-luna', OPENAI_API_KEY: 'k' })).not.toThrow()
  })

  it('rejects a provider it has no key setting for', () => {
    expect(() => parseEnv({ OPENROOM_MODEL: 'mistral/large' })).toThrow(/Unsupported model provider/)
  })
})
