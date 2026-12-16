DROP VIEW eligible_recipients;
CREATE VIEW eligible_recipients AS
SELECT r.id
FROM recipients r
WHERE r.deleted_at IS NULL
  AND r.unsubscribed_at IS NULL
  AND (
      SELECT c.status
      FROM recipient_consent_records c
      WHERE c.recipient_id = r.id AND c.purpose = 'campaign_marketing'
      ORDER BY c.recorded_at DESC, c.id DESC
      LIMIT 1
  ) = 'granted'
  AND NOT EXISTS (
      SELECT 1
      FROM suppression_list s
      WHERE s.recipient_id = r.id
         OR (s.identifier_type = 'telegram_username' AND s.normalized_value = lower(r.telegram_username))
         OR (s.identifier_type = 'telegram_user_id' AND s.normalized_value = r.telegram_user_id)
         OR (s.identifier_type = 'phone' AND s.normalized_value = r.phone_number)
  );

ALTER TABLE campaign_messages ADD COLUMN claimed_at TEXT;
ALTER TABLE campaign_messages ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0);
CREATE UNIQUE INDEX recipients_phone_unique
    ON recipients (phone_number)
    WHERE phone_number IS NOT NULL AND deleted_at IS NULL;

UPDATE campaigns
SET status = 'draft', updated_at = CURRENT_TIMESTAMP
WHERE status = 'scheduled'
  AND NOT EXISTS (
      SELECT 1 FROM campaign_messages WHERE campaign_messages.campaign_id = campaigns.id
  );
