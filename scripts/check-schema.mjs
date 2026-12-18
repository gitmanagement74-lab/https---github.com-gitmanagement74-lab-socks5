import { readdir, readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'

const database = new DatabaseSync(':memory:')
database.exec('PRAGMA foreign_keys = ON')
try {
  const migrationDirectory = new URL('../server/migrations/', import.meta.url)
  const migrations = (await readdir(migrationDirectory)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort()
  for (const migrationName of migrations) {
    if (migrationName === '009_release_deleted_telegram_account_ids.sql') {
      database.prepare(
        `INSERT INTO telegram_accounts (id, account_name, telegram_user_id, deleted_at)
         VALUES (?, 'Previously removed account', 'schema-check-telegram-id', CURRENT_TIMESTAMP)`,
      ).run('80000000-0000-4000-8000-000000000001')
    }
    database.exec(await readFile(new URL(migrationName, migrationDirectory), 'utf8'))
  }

  const releasedTelegramId = database.prepare(
    'SELECT telegram_user_id FROM telegram_accounts WHERE id = ?',
  ).get('80000000-0000-4000-8000-000000000001')
  if (releasedTelegramId?.telegram_user_id !== null) {
    throw new Error('Removed Telegram accounts must release their Telegram user ID.')
  }
  database.prepare(
    `INSERT INTO telegram_accounts (id, account_name, telegram_user_id)
     VALUES (?, 'Re-added account', 'schema-check-telegram-id')`,
  ).run('80000000-0000-4000-8000-000000000002')

  const recipientId = '30000000-0000-4000-8000-000000000001'
  database.prepare('INSERT INTO recipients (id, first_name, telegram_username, phone_number) VALUES (?, ?, ?, ?)').run(recipientId, 'Schema Check', 'schema_check_user', '+15551234567')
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

  database.prepare(
    `INSERT INTO suppression_list (id, recipient_id, identifier_type, normalized_value, reason)
     VALUES (?, ?, 'phone', '+15551234567', 'schema-check')`,
  ).run('50000000-0000-4000-8000-000000000002', recipientId)
  database.prepare("DELETE FROM suppression_list WHERE identifier_type = 'telegram_username'").run()
  const phoneSuppressed = database.prepare('SELECT EXISTS (SELECT 1 FROM eligible_recipients WHERE id = ?) AS eligible').get(recipientId)
  if (phoneSuppressed.eligible) throw new Error('Phone-suppressed recipient must not be eligible.')

  let duplicateRejected = false
  try {
    database.prepare('INSERT INTO recipients (id, telegram_username) VALUES (?, ?)').run('30000000-0000-4000-8000-000000000002', 'SCHEMA_CHECK_USER')
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('errcode' in error) || error.errcode !== 2067) throw error
    duplicateRejected = true
  }
  if (!duplicateRejected) throw new Error('Duplicate usernames must be rejected case-insensitively.')

  let duplicatePhoneRejected = false
  try {
    database.prepare('INSERT INTO recipients (id, first_name, phone_number) VALUES (?, ?, ?)').run('30000000-0000-4000-8000-000000000003', 'Duplicate phone', '+15551234567')
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('errcode' in error) || error.errcode !== 2067) throw error
    duplicatePhoneRejected = true
  }
  if (!duplicatePhoneRejected) throw new Error('Duplicate active recipient phone numbers must be rejected.')

  const importStatement = database.prepare(
    `INSERT INTO recipients (id, first_name, phone_number, source)
     SELECT ?, ?, ?, 'csv_import' WHERE ? = 0
     ON CONFLICT DO NOTHING RETURNING id`,
  )
  const importedRecipient = importStatement.get('30000000-0000-4000-8000-000000000004', 'CSV recipient', '+15551234568', 0)
  if (!importedRecipient?.id) throw new Error('A valid name and phone number CSV row should import.')
  const duplicateImport = importStatement.get('30000000-0000-4000-8000-000000000005', 'Duplicate', '+15551234567', 1)
  if (duplicateImport) throw new Error('A duplicate phone number CSV row must be skipped.')

  const campaignId = '60000000-0000-4000-8000-000000000001'
  database.prepare('INSERT INTO campaigns (id, name, recipient_limit) VALUES (?, ?, ?)').run(campaignId, 'Schema check campaign', 1)
  database.prepare(
    `INSERT INTO campaign_messages (id, campaign_id, recipient_id, body, claimed_at, attempt_count)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, 1)`,
  ).run('70000000-0000-4000-8000-000000000001', campaignId, recipientId, 'Schema check message')
  const delivery = database.prepare('SELECT claimed_at, attempt_count FROM campaign_messages WHERE campaign_id = ?').get(campaignId)
  if (!delivery.claimed_at || delivery.attempt_count !== 1) throw new Error('Campaign delivery lease columns are missing.')

  console.info('SQLite schema checks passed: migrations, Telegram account identity reuse, consent, phone suppression, unique recipients, and campaign delivery state.')
} finally {
  database.close()
}
