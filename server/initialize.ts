import bcrypt from 'bcryptjs'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { env } from './env.js'
import { inTransaction, pool } from './db.js'

async function applyMigrations() {
  await pool.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `)
  const migrationDirectory = fileURLToPath(new URL('./migrations/', import.meta.url))
  const files = (await readdir(migrationDirectory)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort()
  for (const name of files) {
    const alreadyApplied = await pool.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name])
    if (alreadyApplied.rowCount) continue
    const sql = await readFile(new URL(`./migrations/${name}`, import.meta.url), 'utf8')
    await inTransaction(async (client) => {
      await pool.exec(sql)
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name])
    })
    console.info(`Applied SQLite migration ${name}`)
  }
}

async function bootstrapAdmin() {
  const existing = await pool.query(`
    SELECT 1
    FROM users u
    JOIN user_roles ur ON ur.user_id = u.id
    JOIN roles r ON r.id = ur.role_id
    WHERE r.name = 'super_admin' AND u.deleted_at IS NULL
    LIMIT 1
  `)
  if (existing.rowCount) return
  const email = env.BOOTSTRAP_ADMIN_EMAIL
  const password = env.BOOTSTRAP_ADMIN_PASSWORD
  if (!email || !password) {
    throw new Error('Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD before first startup.')
  }
  const passwordHash = await bcrypt.hash(password, 12)
  await inTransaction(async (client) => {
    const user = await client.query<{ id: string }>(
      'INSERT INTO users (id, email, name, password_hash) VALUES ($1, lower($2), $3, $4) RETURNING id',
      [randomUUID(), email, env.BOOTSTRAP_ADMIN_NAME, passwordHash],
    )
    await client.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE name = 'super_admin'`,
      [user.rows[0].id],
    )
  })
  console.info('Created bootstrap administrator.')
}

export async function initializeDatabase() {
  await applyMigrations()
  await bootstrapAdmin()
  await pool.query(
    `UPDATE telegram_accounts SET status = 'authentication_required', connection_status = 'disconnected', updated_at = now()
     WHERE deleted_at IS NULL AND status = 'connecting'`,
  )
  await pool.query(
    `UPDATE telegram_accounts SET status = 'inactive', connection_status = 'disconnected', updated_at = now()
     WHERE deleted_at IS NULL AND status = 'active' AND connection_status = 'connected'
       AND NOT EXISTS (
         SELECT 1 FROM telegram_account_sessions s WHERE s.account_id = telegram_accounts.id
       )`,
  )
  await pool.query(
    `UPDATE campaigns SET status = 'paused', updated_at = now()
     WHERE status IN ('scheduled', 'running')
       AND id IN (
         SELECT ca.campaign_id
         FROM campaign_accounts ca
         JOIN telegram_accounts a ON a.id = ca.account_id
         WHERE a.deleted_at IS NOT NULL OR a.status != 'active' OR a.connection_status != 'connected'
       )`,
  )
}
