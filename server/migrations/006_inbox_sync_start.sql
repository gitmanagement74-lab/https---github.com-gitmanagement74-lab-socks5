ALTER TABLE telegram_accounts ADD COLUMN inbox_sync_started_at TEXT;

UPDATE telegram_accounts
SET inbox_sync_started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE inbox_sync_started_at IS NULL;
