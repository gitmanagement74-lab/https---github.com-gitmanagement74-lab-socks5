UPDATE telegram_accounts
SET telegram_user_id = NULL
WHERE deleted_at IS NOT NULL
  AND telegram_user_id IS NOT NULL;
