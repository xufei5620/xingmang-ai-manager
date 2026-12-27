import { promises as fs } from 'node:fs'
import type { ResolvedClaudeCliExecutable } from './settings-config'

/**
 * What a copy of Claude Code said about itself: its version, models and modes.
 * Asking means starting it twice, and every message gets an adapter of its
 * own, so without this each message starts it three times instead of once.
 * None of it depends on the account or the project folder: the tool is asked
 * without a key, and is never told to read the settings of a folder.
 */
export interface ClaudeToolMemory<T> {
  /** Asks once, however many are waiting. `signal` lets one of them go without disturbing the others. */
  learn(identity: string, ask: () => Promise<T>, signal: AbortSignal): Promise<T>
  /** What is being asked right now is not kept either. */
  forget(): void
}

export function createClaudeToolMemory<T>(): ClaudeToolMemory<T> {
  let known: { readonly identity: string; readonly answer: T } | null = null
  let asking: { readonly identity: string; readonly answer: Promise<T> } | null = null

  async function askNow(identity: string, ask: () => Promise<T>): Promise<T> {
    const entry = { identity, answer: ask() }
    asking = entry
    try {
      const answer = await entry.answer
      if (asking === entry) known = { identity, answer }
      return answer
    } finally {
      if (asking === entry) asking = null
    }
  }

  return {
    async learn(identity, ask, signal) {
      while (true) {
        signal.throwIfAborted()
        if (known?.identity === identity) return known.answer
        if (asking?.identity !== identity) return await askNow(identity, ask)
        // Whoever asked may be stopped before there is an answer. Then somebody else takes over.
        await settledOrAborted(asking.answer, signal)
      }
    },
    forget() {
      known = null
      asking = null
    },
  }
}

function settledOrAborted(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    void work.then(done, done)
  })
}

/** Changes when the tool is updated or replaced, also by somebody else. */
export async function identifyClaudeTool({ executable, baseArgv }: ResolvedClaudeCliExecutable): Promise<string> {
  const files = await Promise.all([executable, ...baseArgv].map(async (file) => {
    const stats = await fs.stat(file).catch(() => null)
    return [file, stats?.size ?? null, stats?.mtimeMs ?? null]
  }))
  return JSON.stringify(files)
}
