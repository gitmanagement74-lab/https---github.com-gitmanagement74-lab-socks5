import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'

const database = new DatabaseSync(':memory:')
database.exec('PRAGMA foreign_keys = ON')
try {
  const migration = await readFile(new URL('../server/migrations/001_initial_schema.sql', import.meta.url), 'utf8')
  database.exec(migration)

  const recipientId = '30000000-0000-4000-8000-000000000001'
  database.prepare('INSERT INTO recipients (id, telegram_username) VALUES (?, ?)').run(recipientId, 'schema_check_user')
  database.prepare(
    `INSERT INTO recipient_consent_records (id, recipient_id, purpose, status, source)
     VALUES (?, ?, 'campaign_marketing', 'granted', 'schema-check')`,
  ).run('40000000-0000-4000-8000-000000000001', recipientId)
  const eligibleBeforeSuppression = database.prepare('SELECT EXISTS (SELECT 1 FROM eligible_recipients WHERE id = ?) AS eligible').get(recipientId)
  if (!eligibleBeforeSuppression.eligible) throw new Error('Granted recipient should be eligible.')

  database.prepare(
    `INSERT INTO suppression_list (id, recipient_id, identifier_type, normalized_value, reason)
     VALUES (?, ?, 'telegram_username', 'schema_check_user', 'schema-check')`,
  ).run('50000000-0000-4000-8000-000000000001', recipientId)
  const eligibleAfterSuppression = database.prepare('SELECT EXISTS (SELECT 1 FROM eligible_recipients WHERE id = ?) AS eligible').get(recipientId)
  if (eligibleAfterSuppression.eligible) throw new Error('Suppressed recipient must not be eligible.')

  let duplicateRejected = false
  try {
    database.prepare('INSERT INTO recipients (id, telegram_username) VALUES (?, ?)').run('30000000-0000-4000-8000-000000000002', 'SCHEMA_CHECK_USER')
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('errcode' in error) || error.errcode !== 2067) throw error
    duplicateRejected = true
  }
  if (!duplicateRejected) throw new Error('Duplicate usernames must be rejected case-insensitively.')

  console.info('SQLite schema checks passed: migration, consent eligibility, suppression, and username uniqueness.')
} finally {
  database.close()
}
