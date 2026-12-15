import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { env } from './env.js'

export type QueryResult<T> = { rows: T[]; rowCount: number }
export type DbClient = { query<T = Record<string, unknown>>(sql: string, values?: SQLInputValue[]): Promise<QueryResult<T>> }

const databasePath = resolve(env.DATABASE_PATH)
mkdirSync(dirname(databasePath), { recursive: true })

const database = new DatabaseSync(databasePath)
database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
database.function('now', () => new Date().toISOString())

const transactionContext = new AsyncLocalStorage<boolean>()
let lockQueue = Promise.resolve()

async function acquireLock() {
  let release = () => {}
  const previous = lockQueue
  lockQueue = new Promise<void>((resolveLock) => { release = resolveLock })
  await previous
  return release
}

function execute<T>(sql: string, values: SQLInputValue[] = []): QueryResult<T> {
  const bindings = [...sql.matchAll(/\$(\d+)/g)].map((match) => values[Number(match[1]) - 1])
  const statement = database.prepare(sql.replace(/\$\d+/g, '?'))
  if (statement.columns().length > 0) {
    const rows = statement.all(...bindings) as T[]
    return { rows, rowCount: rows.length }
  }
  const result = statement.run(...bindings)
  return { rows: [], rowCount: Number(result.changes) }
}

async function query<T = Record<string, unknown>>(sql: string, values: SQLInputValue[] = []): Promise<QueryResult<T>> {
  if (transactionContext.getStore()) return execute<T>(sql, values)
  const release = await acquireLock()
  try {
    return execute<T>(sql, values)
  } finally {
    release()
  }
}

export const pool = {
  query,
  async exec(sql: string) {
    if (transactionContext.getStore()) {
      database.exec(sql)
      return
    }
    const release = await acquireLock()
    try {
      database.exec(sql)
    } finally {
      release()
    }
  },
  async end() {
    if (database.isOpen) database.close()
  },
}

export async function inTransaction<T>(work: (client: DbClient) => Promise<T>): Promise<T> {
  const release = await acquireLock()
  try {
    execute('BEGIN IMMEDIATE')
    return await transactionContext.run(true, async () => {
      try {
        const result = await work({ query })
        execute('COMMIT')
        return result
      } catch (error) {
        execute('ROLLBACK')
        throw error
      }
    })
  } finally {
    release()
  }
}
