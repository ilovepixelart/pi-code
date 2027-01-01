/**
 * Optional LongMemory adapter for the memory extension.
 *
 * Setup: Node.js >=20 for the package (this repository requires >=22.19) and the
 * optional npm dependency longmemory@2.1.6 (`npm install longmemory@2.1.6`, or a
 * normal npm install of pi-code). No service or Python package is involved. The
 * default in-memory store needs nothing further; the persistent form below uses
 * SQLite, which needs better-sqlite3 built by an install that does not pass
 * --ignore-scripts. Imported lazily with `await import('longmemory')` so nothing
 * loads unless the memory extension opts into autoMemoryStorage: "longmemory".
 *
 * Only the verified SDK surface is used: createMemory, ingest, recall and close.
 */

export type LongMemoryOptions = {
  store?: 'sqlite'
  db_path?: string
  tenant_id?: string
  user_id?: string
}

export type LongMemoryIngestInput = { user_id: string; text: string }

export type LongMemoryRecallInput = { text: string; mode: 'strict' }

export type LongMemoryProvider = {
  ingest: (input: LongMemoryIngestInput) => Promise<unknown>
  recall: (input: LongMemoryRecallInput) => Promise<unknown>
  close: () => Promise<void>
}

type LongMemoryModule = {
  createMemory: (options?: LongMemoryOptions) => LongMemoryProvider | Promise<LongMemoryProvider>
}

export async function createLongMemoryProvider(options?: LongMemoryOptions): Promise<LongMemoryProvider> {
  const { createMemory } = (await import('longmemory')) as LongMemoryModule
  const memory = await createMemory(options)
  return {
    ingest: (input) => memory.ingest(input),
    recall: (input) => memory.recall(input),
    close: () => memory.close(),
  }
}
