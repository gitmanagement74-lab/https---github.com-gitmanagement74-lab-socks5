import { randomUUID } from 'node:crypto'
import { inTransaction, pool, type DbClient } from './db.js'
import { sendTelegramCampaignMessage, TELEGRAM_RECONNECT_REQUIRED, TelegramIntegrationError } from './telegram.js'

const CAMPAIGN_DAILY_LIMIT = 20
const DELIVERY_INTERVAL_MS = 10_000
let processing = false

type DeliveryJob = {
  id: string
  campaign_id: string
  campaign_name: string
  account_id: string
  recipient_id: string
  recipient_name: string
  phone_number: string | null
  body: string
}

async function claimNextMessage() {
  return inTransaction(async (client) => {
    const claimed = await client.query<{ id: string }>(
      `UPDATE campaign_messages
       SET claimed_at = now(), attempt_count = attempt_count + 1
       WHERE id = (
         SELECT cm.id
         FROM campaign_messages cm
         JOIN campaigns c ON c.id = cm.campaign_id
         JOIN telegram_accounts a ON a.id = cm.account_id
         WHERE cm.status = 'pending'
           AND cm.claimed_at IS NULL
           AND c.deleted_at IS NULL
           AND c.status IN ('scheduled', 'running')
           AND a.deleted_at IS NULL
           AND a.status = 'active'
           AND a.connection_status = 'connected'
           AND datetime(COALESCE(cm.scheduled_at, c.schedule_at)) <= datetime('now')
           AND NOT EXISTS (
             SELECT 1 FROM campaign_messages leased
             WHERE leased.account_id = a.id AND leased.status = 'pending' AND leased.claimed_at IS NOT NULL
           )
           AND (CASE WHEN a.messages_sent_today_date = date('now') THEN a.messages_sent_today ELSE 0 END)
               < CASE WHEN a.daily_message_limit > 0 AND a.daily_message_limit < $1 THEN a.daily_message_limit ELSE $1 END
         ORDER BY COALESCE(cm.scheduled_at, c.schedule_at), cm.created_at
         LIMIT 1
       )
       AND status = 'pending' AND claimed_at IS NULL
       RETURNING id`,
      [CAMPAIGN_DAILY_LIMIT],
    )
    if (!claimed.rows[0]) return null

    const job = await client.query<DeliveryJob>(
      `SELECT cm.id, cm.campaign_id, c.name AS campaign_name, cm.account_id,
         cm.recipient_id, trim(r.first_name || ' ' || r.last_name) AS recipient_name,
         r.phone_number, cm.body
       FROM campaign_messages cm
       JOIN campaigns c ON c.id = cm.campaign_id
       JOIN recipients r ON r.id = cm.recipient_id
       WHERE cm.id = $1`,
      [claimed.rows[0].id],
    )
    await client.query(
      `UPDATE campaigns SET status = 'running', updated_at = now()
       WHERE id = $1 AND status = 'scheduled'`,
      [job.rows[0].campaign_id],
    )
    return job.rows[0]
  })
}

async function recordSkipped(job: DeliveryJob, reason: string) {
  await inTransaction(async (client) => {
    await client.query(
      `UPDATE campaign_messages SET status = 'cancelled', failure_reason = $2, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [job.id, reason],
    )
    await client.query(
      `UPDATE campaign_recipients SET status = 'unsubscribed'
       WHERE campaign_id = $1 AND recipient_id = $2 AND status = 'queued'`,
      [job.campaign_id, job.recipient_id],
    )
    await finalizeCampaignIfDone(client, job.campaign_id)
  })
}

async function recordFailure(job: DeliveryJob, reason: string, pauseCampaign: boolean) {
  await inTransaction(async (client) => {
    await client.query(
      `UPDATE campaign_messages SET status = 'failed', failure_reason = $2, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [job.id, reason.slice(0, 500)],
    )
    await client.query(
      `UPDATE campaign_recipients SET status = 'failed'
       WHERE campaign_id = $1 AND recipient_id = $2 AND status = 'queued'`,
      [job.campaign_id, job.recipient_id],
    )
    if (pauseCampaign) {
      await client.query(
        `UPDATE campaigns SET status = 'paused', updated_at = now() WHERE id = $1`,
        [job.campaign_id],
      )
    } else {
      await finalizeCampaignIfDone(client, job.campaign_id)
    }
    await client.query(
      `INSERT INTO message_logs (id, campaign_message_id, account_id, recipient_id, event_type, details)
       VALUES ($1, $2, $3, $4, 'campaign_message_failed', json_object('message', $5))`,
      [randomUUID(), job.id, job.account_id, job.recipient_id, reason.slice(0, 500)],
    )
  })
}

async function pauseBeforeDelivery(job: DeliveryJob, reason: string) {
  await inTransaction(async (client) => {
    await client.query(
      `UPDATE campaign_messages SET claimed_at = NULL, failure_reason = $2, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [job.id, reason],
    )
    await client.query(
      `UPDATE campaigns SET status = 'paused', updated_at = now()
       WHERE id = $1 AND status IN ('scheduled', 'running')`,
      [job.campaign_id],
    )
    await client.query(
      `INSERT INTO message_logs (id, campaign_message_id, account_id, recipient_id, event_type, details)
       VALUES ($1, $2, $3, $4, 'campaign_delivery_paused', json_object('message', $5))`,
      [randomUUID(), job.id, job.account_id, job.recipient_id, reason],
    )
  })
}

async function recordSuccess(job: DeliveryJob, result: { telegramMessageId: string; telegramUserId: string; sentAt: string }) {
  await inTransaction(async (client) => {
    await client.query(
      `UPDATE campaign_messages
       SET status = 'sent', telegram_message_id = $2, sent_at = $3, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [job.id, result.telegramMessageId, result.sentAt],
    )
    await client.query(
      `UPDATE campaign_recipients SET status = 'sent'
       WHERE campaign_id = $1 AND recipient_id = $2 AND status = 'queued'`,
      [job.campaign_id, job.recipient_id],
    )
    await client.query(
      `UPDATE recipients SET telegram_user_id = $2, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL`,
      [job.recipient_id, result.telegramUserId],
    )
    await client.query(
      `UPDATE telegram_accounts SET status = 'active', connection_status = 'connected',
         messages_sent_today = CASE
           WHEN messages_sent_today_date = date('now') THEN messages_sent_today + 1 ELSE 1 END,
         messages_sent_today_date = date('now'), total_messages_sent = total_messages_sent + 1,
         last_activity_at = $2, updated_at = now()
       WHERE id = $1`,
      [job.account_id, result.sentAt],
    )
    await client.query(
      `INSERT INTO message_logs (id, campaign_message_id, account_id, recipient_id, event_type, details)
       VALUES ($1, $2, $3, $4, 'campaign_message_sent', json_object('telegram_message_id', $5))`,
      [randomUUID(), job.id, job.account_id, job.recipient_id, result.telegramMessageId],
    )
    await finalizeCampaignIfDone(client, job.campaign_id)
  })
}

async function finalizeCampaignIfDone(client: DbClient, campaignId: string) {
  await client.query(
    `UPDATE campaigns SET status = 'completed', updated_at = now()
     WHERE id = $1 AND status IN ('scheduled', 'running')
       AND NOT EXISTS (
         SELECT 1 FROM campaign_messages WHERE campaign_id = $1 AND status = 'pending'
       )`,
    [campaignId],
  )
}

async function processNextMessage() {
  if (processing) return
  processing = true
  let job: DeliveryJob | null = null
  try {
    job = await claimNextMessage()
    if (!job) return
    const deliveryState = await pool.query<{ campaign_status: string; account_status: string; connection_status: string }>(
      `SELECT c.status AS campaign_status, a.status AS account_status, a.connection_status
       FROM campaigns c JOIN telegram_accounts a ON a.id = $2
       WHERE c.id = $1 AND c.deleted_at IS NULL AND a.deleted_at IS NULL`,
      [job.campaign_id, job.account_id],
    )
    if (!deliveryState.rows[0]
      || !['scheduled', 'running'].includes(deliveryState.rows[0].campaign_status)
      || deliveryState.rows[0].account_status !== 'active'
      || deliveryState.rows[0].connection_status !== 'connected') {
      await pool.query(
        `UPDATE campaign_messages SET claimed_at = NULL
         WHERE id = $1 AND status = 'pending'`,
        [job.id],
      )
      return
    }
    const eligible = await pool.query<{ eligible: number }>(
      'SELECT EXISTS (SELECT 1 FROM eligible_recipients WHERE id = $1) AS eligible',
      [job.recipient_id],
    )
    if (!eligible.rows[0]?.eligible) {
      await recordSkipped(job, 'Consent was withdrawn or this recipient was suppressed before delivery.')
      return
    }
    if (!job.phone_number) {
      await recordFailure(job, 'Recipient has no phone number; no message was sent.', false)
      return
    }

    const result = await sendTelegramCampaignMessage(job.account_id, {
      id: job.recipient_id,
      phoneNumber: job.phone_number,
      name: job.recipient_name,
    }, job.body)
    await recordSuccess(job, result)
  } catch (error) {
    if (!job) {
      console.error('Campaign delivery worker failed before claiming a message:', error)
      return
    }
    const reason = error instanceof TelegramIntegrationError ? error.message : 'Telegram message delivery failed unexpectedly.'
    if (error instanceof TelegramIntegrationError && error.status === 409 && reason === TELEGRAM_RECONNECT_REQUIRED) {
      await pauseBeforeDelivery(job, reason)
      return
    }
    const shouldPause = error instanceof TelegramIntegrationError
      && (error.status === 429 || error.status === 403 || error.status === 409 || error.status >= 500)
    await recordFailure(job, reason, shouldPause)
  } finally {
    processing = false
  }
}

export async function recoverInterruptedCampaignMessages() {
  await inTransaction(async (client) => {
    await client.query(
      `UPDATE campaign_recipients SET status = 'failed'
       WHERE status = 'queued' AND EXISTS (
         SELECT 1 FROM campaign_messages cm
         WHERE cm.campaign_id = campaign_recipients.campaign_id
           AND cm.recipient_id = campaign_recipients.recipient_id
           AND cm.status = 'pending' AND cm.claimed_at IS NOT NULL
       )`,
    )
    await client.query(
      `UPDATE campaign_messages
       SET status = 'failed',
           failure_reason = 'Delivery status is unknown after a server restart; verify in Telegram before retrying.',
           updated_at = now()
       WHERE status = 'pending' AND claimed_at IS NOT NULL`,
    )
    await client.query(
      `UPDATE campaigns SET status = 'paused', updated_at = now()
       WHERE status = 'running'
         AND EXISTS (SELECT 1 FROM campaign_messages WHERE campaign_id = campaigns.id AND status = 'failed')
         AND EXISTS (SELECT 1 FROM campaign_messages WHERE campaign_id = campaigns.id AND status = 'pending')`,
    )
    await client.query(
      `UPDATE campaigns SET status = 'completed', updated_at = now()
       WHERE status = 'running'
         AND NOT EXISTS (SELECT 1 FROM campaign_messages WHERE campaign_id = campaigns.id AND status = 'pending')`,
    )
  })
}

export function startCampaignDeliveryWorker() {
  const timer = setInterval(() => {
    void processNextMessage().catch((error: unknown) => console.error('Campaign delivery worker failed:', error))
  }, DELIVERY_INTERVAL_MS)
  timer.unref()
  void processNextMessage().catch((error: unknown) => console.error('Campaign delivery worker failed:', error))
}
