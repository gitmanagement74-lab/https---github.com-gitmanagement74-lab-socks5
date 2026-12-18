import bcrypt from 'bcryptjs'
import cookieParser from 'cookie-parser'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from 'express'
import rateLimit from 'express-rate-limit'
import helmet from 'helmet'
import { z } from 'zod'
import { env } from './env.js'
import { inTransaction, pool, type DbClient } from './db.js'
import { distributeCampaignRecipients } from './campaignAssignment.js'
import {
  activateTelegramSession, beginTelegramLogin, cancelTelegramLogin, connectSavedTelegramAccount,
  checkConfiguredTelegramProxy, disconnectTelegramAccount, getTelegramInboxMessages, listTelegramInboxDialogs,
  markTelegramInboxRead, sendTelegramInboxMessage, TELEGRAM_RECONNECT_REQUIRED, TelegramIntegrationError, verifyTelegramLogin,
} from './telegram.js'

type UserSession = { id: string; email: string; name: string; roles: string[] }
type ApiRequest = Request & { user?: UserSession }
type ProxyDbRow = { id: string; host: string; port: number; protocol: string; country: string; city: string; status: string; ping_ms: number | null; created_at: string }
type RecipientDbRow = { id: string; first_name: string; last_name: string; telegram_username: string | null; phone_number: string | null; country: string; created_at: string }
type CampaignDbRow = { id: string; name: string; description: string; status: string; recipient_limit: number; schedule_at: string | null; created_at: string }
type TelegramAccountDbRow = {
  id: string; account_name: string; phone_number: string | null; telegram_user_id: string | null; username: string | null
  status: string; connection_status: string; daily_message_limit: number; messages_sent_today: number
  total_messages_sent: number; last_activity_at: string | null; created_at: string; has_session?: number
}
class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const uuidSchema = z.string().uuid()
const proxySchema = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.coerce.number().int().min(1).max(65535),
  protocol: z.enum(['SOCKS5', 'HTTP', 'HTTPS']),
  country: z.string().trim().max(100).default(''),
  city: z.string().trim().max(100).default(''),
})
const telegramAccountSchema = z.object({
  accountName: z.string().trim().min(1).max(120),
  phoneNumber: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, 'Use an international phone number such as +15551234567.'),
})
const telegramAccountImportSchema = z.object({
  phoneNumbers: z.array(z.string().regex(/^\+[1-9]\d{6,14}$/)).min(1).max(5000),
})
const telegramDailyLimitSchema = z.object({
  dailyMessageLimit: z.coerce.number().int().min(1).max(20),
})
const bulkTelegramDailyLimitSchema = z.object({
  accountIds: z.array(uuidSchema).min(1).max(500)
    .refine((ids) => new Set(ids).size === ids.length, 'Select each Telegram account only once.'),
  dailyMessageLimit: z.coerce.number().int().min(1).max(20),
})
const bulkRecipientDeleteSchema = z.object({
  ids: z.array(uuidSchema).min(1).max(1000)
    .refine((ids) => new Set(ids).size === ids.length, 'Select each recipient only once.'),
})
const recipientSchema = z.object({
  name: z.string().trim().min(1).max(120),
  phoneNumber: z.string().trim().transform(normalizePhoneNumber)
    .refine((value) => value.length > 0, 'Use an international phone number such as +15551234567.'),
  consent: z.boolean().default(false),
  consentSource: z.string().trim().max(500).default(''),
})
const importRecipientSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  rows: z.array(recipientSchema).min(1).max(5000),
})
const campaignSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).default(''),
  message: z.string().trim().min(1).max(4096),
  link: z.string().trim().max(2048).default(''),
  recipientIds: z.array(uuidSchema).min(1).max(1000)
    .refine((ids) => new Set(ids).size === ids.length, 'Select each recipient only once.'),
  accountIds: z.array(uuidSchema).min(1).max(500)
    .refine((ids) => new Set(ids).size === ids.length, 'Select each Telegram account only once.'),
  scheduleAt: z.string().datetime({ offset: true }),
}).superRefine((value, context) => {
  const variables = [...value.message.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)]
  for (const [, variable] of variables) {
    if (!['name', 'link'].includes(variable.trim().toLowerCase())) {
      context.addIssue({ code: 'custom', path: ['message'], message: `Unsupported message variable {{${variable}}}.` })
    }
  }
  if (variables.some(([, variable]) => variable.trim().toLowerCase() === 'link') && !value.link) {
    context.addIssue({ code: 'custom', path: ['link'], message: 'Enter a campaign URL to use {{link}}.' })
  }
  if (value.link) {
    try {
      const url = new URL(value.link)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported URL protocol.')
    } catch {
      context.addIssue({ code: 'custom', path: ['link'], message: 'Enter a valid http or https campaign URL.' })
    }
  }
})
const warmupPlanSchema = z.object({
  accountId: uuidSchema,
  startsOn: z.string().date(),
  initialDailyLimit: z.coerce.number().int().min(1).max(100),
  targetDailyLimit: z.coerce.number().int().min(1).max(1000),
  dailyIncrement: z.coerce.number().int().min(1).max(100),
}).refine((value) => value.targetDailyLimit >= value.initialDailyLimit, {
  path: ['targetDailyLimit'],
  message: 'Target daily limit must be at least the initial daily limit.',
})
const templateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  category: z.string().trim().max(80).default(''),
  body: z.string().trim().min(1).max(5000),
})
const phoneCheckSchema = z.object({
  phoneNumbers: z.array(z.string().trim().min(1).max(64)).min(1).max(1000),
})
const userCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(200),
  roleId: uuidSchema,
})
const userUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  status: z.enum(['active', 'disabled', 'locked']),
  roleId: uuidSchema,
  password: z.string().min(12).max(200).optional().or(z.literal('')),
})
const agentLinkSchema = z.object({
  title: z.string().trim().min(1).max(120),
  agentUserId: uuidSchema,
})

function normalizePhoneNumber(value: string) {
  const compact = value.trim().replace(/[\s().-]/g, '')
  const international = compact.startsWith('00') ? `+${compact.slice(2)}` : compact
  return /^\+[1-9]\d{6,14}$/.test(international) ? international : ''
}

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', 1)
app.use(helmet())
app.use(express.json({ limit: '2mb' }))
app.use(cookieParser())
app.use((req, res, next) => {
  const origin = req.get('origin')
  const allowedOrigins = env.APP_ORIGINS.split(',').map((item) => item.trim()).filter(Boolean)
  const host = req.get('host')
  let sameOrigin = false
  if (origin && host) {
    try {
      sameOrigin = new URL(origin).origin === new URL(`${req.protocol}://${host}`).origin
    } catch {
      sameOrigin = false
    }
  }
  if (origin && !allowedOrigins.includes(origin) && !sameOrigin) {
    res.status(403).json({ error: 'Request origin is not allowed.' })
    return
  }
  next()
})

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Try again later.' },
})
const telegramAuthLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many Telegram authentication attempts. Try again later.' },
})
const telegramReplyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many inbox replies in a short period. Try again later.' },
})
const proxyCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many proxy checks in a short period. Try again later.' },
})
const agentReferralLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many referral form requests. Try again later.' },
})

function hashToken(token: string) {
  return createHash('sha256').update(token).digest()
}

function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: env.NODE_ENV === 'production',
    path: '/',
    maxAge: env.SESSION_TTL_HOURS * 60 * 60 * 1000,
  }
}

function requireAuth(req: ApiRequest, res: Response, next: NextFunction) {
  const token = req.cookies?.telecrm_session
  if (typeof token !== 'string' || token.length < 40) {
    res.status(401).json({ error: 'Authentication required.' })
    return
  }
  void pool.query<UserSession & { role_names: string }>(`
    SELECT u.id, u.email, u.name, group_concat(r.name) AS role_names
    FROM auth_sessions s
    JOIN users u ON u.id = s.user_id
    JOIN user_roles ur ON ur.user_id = u.id
    JOIN roles r ON r.id = ur.role_id
    WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
      AND u.status = 'active' AND u.deleted_at IS NULL
    GROUP BY u.id, u.email, u.name
    LIMIT 1
  `, [hashToken(token)]).then(({ rows }) => {
    if (!rows[0]) {
      res.clearCookie('telecrm_session', sessionCookieOptions())
      res.status(401).json({ error: 'Session expired. Sign in again.' })
      return
    }
    req.user = { id: rows[0].id, email: rows[0].email, name: rows[0].name, roles: rows[0].role_names.split(',') }
    next()
  }).catch(next)
}

function requireRoles(...roles: string[]) {
  return (req: ApiRequest, res: Response, next: NextFunction) => {
    if (!req.user || !req.user.roles.some((role) => role === 'super_admin' || roles.includes(role))) {
      res.status(403).json({ error: 'You do not have permission to perform this action.' })
      return
    }
    next()
  }
}

async function writeActivity(client: DbClient, userId: string, action: string, entityType: string, entityId: string | null, message: string) {
  await client.query(
    `INSERT INTO activity_logs (id, user_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, $4, $5, json_object('message', $6))`,
    [randomUUID(), userId, action, entityType, entityId, message],
  )
}

function activityMessage(details: unknown, actorName: string | null, action: string) {
  const parsed = typeof details === 'string' ? JSON.parse(details) as { message?: unknown } : details
  if (typeof parsed === 'object' && parsed !== null && 'message' in parsed && typeof parsed.message === 'string') {
    return parsed.message
  }
  return `${actorName ?? 'System'}: ${action}`
}

app.get('/api/health', async (_req, res) => {
  await pool.query('SELECT 1')
  res.json({ status: 'ok', database: 'connected' })
})

app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const input = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(200) }).parse(req.body)
  const result = await pool.query<{ id: string; email: string; name: string; password_hash: string; role_names: string }>(
    `SELECT u.id, u.email, u.name, u.password_hash,
       COALESCE((SELECT group_concat(r.name) FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id), '') AS role_names
     FROM users u WHERE lower(u.email) = lower($1) AND u.status = 'active' AND u.deleted_at IS NULL LIMIT 1`,
    [input.email],
  )
  const user = result.rows[0]
  if (!user || !(await bcrypt.compare(input.password, user.password_hash))) {
    throw new HttpError(401, 'Email or password is incorrect.')
  }
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + env.SESSION_TTL_HOURS * 60 * 60 * 1000).toISOString()
  await pool.query(
    'INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)',
    [randomUUID(), user.id, hashToken(token), expiresAt],
  )
  await pool.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id])
  res.cookie('telecrm_session', token, sessionCookieOptions())
  res.json({ user: { id: user.id, email: user.email, name: user.name, roles: user.role_names ? user.role_names.split(',') : [] } })
})

app.get('/api/auth/me', requireAuth, (req: ApiRequest, res) => {
  res.json({ user: req.user })
})

app.post('/api/auth/logout', requireAuth, async (req: ApiRequest, res) => {
  const token = req.cookies.telecrm_session as string
  await pool.query('UPDATE auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [hashToken(token)])
  res.clearCookie('telecrm_session', sessionCookieOptions())
  res.status(204).end()
})

app.get('/api/public/agent-links/:code', agentReferralLimiter, async (req, res) => {
  const code = z.string().regex(/^[A-Za-z0-9_-]{10,24}$/).parse(req.params.code)
  const link = await pool.query<{ id: string; title: string; agent_name: string; revoked_at: string | null }>(
    `SELECT l.id, l.title, l.revoked_at, u.name AS agent_name
     FROM agent_links l JOIN users u ON u.id = l.agent_user_id
     WHERE l.code = $1 LIMIT 1`,
    [code],
  )
  if (!link.rows[0] || link.rows[0].revoked_at) throw new HttpError(404, 'This agent link is no longer available.')
  await inTransaction(async (client) => {
    await client.query('INSERT INTO agent_link_visits (id, link_id) VALUES ($1, $2)', [randomUUID(), link.rows[0].id])
    await client.query('UPDATE agent_links SET view_count = view_count + 1 WHERE id = $1', [link.rows[0].id])
  })
  res.json({ title: link.rows[0].title, agentName: link.rows[0].agent_name })
})

app.post('/api/public/agent-links/:code/leads', agentReferralLimiter, async (req, res) => {
  const code = z.string().regex(/^[A-Za-z0-9_-]{10,24}$/).parse(req.params.code)
  const input = z.object({
    name: z.string().trim().min(1).max(120),
    phoneNumber: z.string().trim().min(1).max(64),
    consent: z.boolean().default(false),
  }).parse(req.body)
  const phoneNumber = normalizePhoneNumber(input.phoneNumber)
  if (!phoneNumber) throw new HttpError(400, 'Enter the phone number in international format, such as +15551234567.')
  const link = await pool.query<{ id: string; revoked_at: string | null }>(
    'SELECT id, revoked_at FROM agent_links WHERE code = $1 LIMIT 1',
    [code],
  )
  if (!link.rows[0] || link.rows[0].revoked_at) throw new HttpError(404, 'This agent link is no longer available.')
  const recipient = await inTransaction(async (client) => {
    const duplicate = await client.query(
      'SELECT 1 FROM recipients WHERE phone_number = $1 AND deleted_at IS NULL LIMIT 1',
      [phoneNumber],
    )
    if (duplicate.rowCount) throw new HttpError(409, 'A recipient with this phone number already exists.')
    const created = await client.query<{ id: string }>(
      `INSERT INTO recipients (id, first_name, phone_number, source, agent_link_id)
       VALUES ($1, $2, $3, 'agent_link', $4)
       RETURNING id`,
      [randomUUID(), input.name, phoneNumber, link.rows[0].id],
    )
    if (input.consent) {
      await client.query(
        `INSERT INTO recipient_consent_records (id, recipient_id, purpose, status, source)
         VALUES ($1, $2, 'campaign_marketing', 'granted', 'Agent referral form opt-in')`,
        [randomUUID(), created.rows[0].id],
      )
    }
    await client.query('UPDATE agent_links SET lead_count = lead_count + 1 WHERE id = $1', [link.rows[0].id])
    await client.query(
      `INSERT INTO activity_logs (id, action, entity_type, entity_id, details)
       VALUES ($1, 'recipient.attributed', 'recipient', $2, json_object('message', 'Received an agent referral lead'))`,
      [randomUUID(), created.rows[0].id],
    )
    return created.rows[0]
  })
  res.status(201).json({ id: recipient.id })
})

app.use('/api', requireAuth)

app.get('/api/summary', async (_req, res) => {
  const result = await pool.query<{
    proxy_count: string; recipient_count: string; eligible_recipient_count: string;
    campaign_count: string; scheduled_campaign_count: string; account_count: string; messages_sent: string;
  }>(`
    SELECT
      (SELECT count(*) FROM proxies WHERE deleted_at IS NULL) AS proxy_count,
      (SELECT count(*) FROM recipients WHERE deleted_at IS NULL) AS recipient_count,
      (SELECT count(*) FROM eligible_recipients) AS eligible_recipient_count,
      (SELECT count(*) FROM campaigns WHERE deleted_at IS NULL) AS campaign_count,
      (SELECT count(*) FROM campaigns WHERE deleted_at IS NULL AND status IN ('scheduled', 'running')) AS scheduled_campaign_count,
      (SELECT count(*) FROM telegram_accounts WHERE deleted_at IS NULL) AS account_count,
      (SELECT coalesce(sum(total_messages_sent), 0) FROM telegram_accounts WHERE deleted_at IS NULL) AS messages_sent
  `)
  const row = result.rows[0]
  res.json({
    proxies: Number(row.proxy_count),
    recipients: Number(row.recipient_count),
    eligible: Number(row.eligible_recipient_count),
    campaigns: Number(row.campaign_count),
    scheduled: Number(row.scheduled_campaign_count),
    accounts: Number(row.account_count),
    messagesSent: Number(row.messages_sent),
  })
})

app.get('/api/proxies', async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT p.id, p.host, p.port, p.protocol, p.country, p.city, p.status,
      p.ping_ms, p.created_at,
      a.account_name AS bound_account
    FROM proxies p
    LEFT JOIN account_proxy_bindings b ON b.proxy_id = p.id AND b.unbound_at IS NULL
    LEFT JOIN telegram_accounts a ON a.id = b.account_id AND a.deleted_at IS NULL
    WHERE p.deleted_at IS NULL
    ORDER BY p.created_at DESC
  `)
  res.json(rows.map((row) => ({
    id: row.id, host: row.host, port: row.port, protocol: row.protocol,
    country: row.country, city: row.city, boundAccount: row.bound_account ?? '',
    status: row.status, ping: row.ping_ms, createdAt: row.created_at,
  })))
})

app.post('/api/proxies/:id/check', requireRoles('admin'), proxyCheckLimiter, async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const result = await pool.query<{ host: string; port: number; protocol: string }>(
    'SELECT host, port, protocol FROM proxies WHERE id = $1 AND deleted_at IS NULL',
    [id],
  )
  const proxy = result.rows[0]
  if (!proxy) throw new HttpError(404, 'Proxy not found.')

  let pingMs: number
  try {
    pingMs = await checkConfiguredTelegramProxy(proxy)
  } catch (error) {
    if (error instanceof TelegramIntegrationError && (error.status === 502 || error.status === 504)) {
      await inTransaction(async (client) => {
        await client.query(
          `UPDATE proxies SET status = 'unavailable', ping_ms = NULL, last_checked_at = now(), updated_at = now()
           WHERE id = $1 AND deleted_at IS NULL`,
          [id],
        )
        await writeActivity(client, req.user!.id, 'proxy.checked', 'proxy', id, `Telegram route check failed for ${proxy.protocol} proxy ${proxy.host}:${proxy.port}`)
      })
    }
    throw error
  }

  const checked = await inTransaction(async (client) => {
    const updated = await client.query<{ status: string; ping_ms: number | null; last_checked_at: string }>(
      `UPDATE proxies SET status = 'available', ping_ms = $2, last_checked_at = now(), updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING status, ping_ms, last_checked_at`,
      [id, pingMs],
    )
    if (!updated.rows[0]) throw new HttpError(404, 'Proxy not found.')
    await writeActivity(client, req.user!.id, 'proxy.checked', 'proxy', id, `Telegram route verified for ${proxy.protocol} proxy ${proxy.host}:${proxy.port} in ${pingMs} ms`)
    return updated.rows[0]
  })
  res.json({ status: checked.status, ping: checked.ping_ms, lastCheckedAt: checked.last_checked_at })
})

app.post('/api/proxies', requireRoles('admin'), async (req: ApiRequest, res) => {
  const input = proxySchema.parse(req.body)
  const proxy = await inTransaction(async (client) => {
    const { rows } = await client.query<ProxyDbRow>(
      `INSERT INTO proxies (id, host, port, protocol, country, city)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, host, port, protocol, country, city, status, ping_ms, created_at`,
      [randomUUID(), input.host, input.port, input.protocol, input.country, input.city],
    )
    await writeActivity(client, req.user!.id, 'proxy.created', 'proxy', rows[0].id, `Added ${input.protocol} proxy ${input.host}:${input.port}`)
    return rows[0]
  })
  res.status(201).json({ ...proxy, boundAccount: '', createdAt: proxy.created_at })
})

app.post('/api/proxies/import', requireRoles('admin'), async (req: ApiRequest, res) => {
  const input = z.object({ proxies: z.array(proxySchema).min(1).max(1000) }).parse(req.body)
  const imported = await inTransaction(async (client) => {
    let count = 0
    for (const proxy of input.proxies) {
      const result = await client.query(
        `INSERT INTO proxies (id, host, port, protocol, country, city)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [randomUUID(), proxy.host, proxy.port, proxy.protocol, proxy.country, proxy.city],
      )
      count += result.rowCount ?? 0
    }
    await writeActivity(client, req.user!.id, 'proxy.imported', 'proxy', null, `Imported ${count} proxy connections`)
    return count
  })
  res.status(201).json({ imported, skipped: input.proxies.length - imported })
})

app.delete('/api/proxies/:id', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  await inTransaction(async (client) => {
    const result = await client.query('UPDATE proxies SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING host, port', [id])
    if (!result.rowCount) throw new HttpError(404, 'Proxy not found.')
    await client.query('UPDATE account_proxy_bindings SET unbound_at = now() WHERE proxy_id = $1 AND unbound_at IS NULL', [id])
    await writeActivity(client, req.user!.id, 'proxy.deleted', 'proxy', id, `Removed proxy ${result.rows[0].host}:${result.rows[0].port}`)
  })
  res.status(204).end()
})

app.get('/api/telegram-accounts', async (_req, res) => {
  const { rows } = await pool.query<TelegramAccountDbRow>(`
    SELECT id, account_name, phone_number, telegram_user_id, username, status, connection_status,
      daily_message_limit,
      CASE WHEN messages_sent_today_date = date('now') THEN messages_sent_today ELSE 0 END AS messages_sent_today,
      total_messages_sent, last_activity_at, created_at,
      EXISTS (SELECT 1 FROM telegram_account_sessions s WHERE s.account_id = telegram_accounts.id) AS has_session
    FROM telegram_accounts
    WHERE deleted_at IS NULL
    ORDER BY created_at DESC
    LIMIT 500
  `)
  res.json(rows.map((row) => ({
    id: row.id, accountName: row.account_name, phoneNumber: row.phone_number ?? '',
    telegramUserId: row.telegram_user_id ?? '', username: row.username ?? '',
    status: row.status, connectionStatus: row.connection_status,
    dailyMessageLimit: row.daily_message_limit, messagesSentToday: row.messages_sent_today,
    totalMessagesSent: row.total_messages_sent, lastActivityAt: row.last_activity_at ?? '',
    hasSession: Boolean(row.has_session),
    createdAt: row.created_at,
  })))
})

app.patch('/api/telegram-accounts/:id/daily-limit', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const { dailyMessageLimit } = telegramDailyLimitSchema.parse(req.body)
  const updated = await inTransaction(async (client) => {
    const result = await client.query<{ account_name: string; daily_message_limit: number }>(
      `UPDATE telegram_accounts SET daily_message_limit = $2, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING account_name, daily_message_limit`,
      [id, dailyMessageLimit],
    )
    if (!result.rows[0]) throw new HttpError(404, 'Telegram account not found.')
    await writeActivity(client, req.user!.id, 'telegram_account.daily_limit_updated', 'telegram_account', id, `Set ${result.rows[0].account_name} daily message limit to ${dailyMessageLimit}`)
    return result.rows[0]
  })
  res.json({ dailyMessageLimit: updated.daily_message_limit })
})

app.patch('/api/telegram-accounts/bulk-daily-limit', requireRoles('admin'), async (req: ApiRequest, res) => {
  const { accountIds, dailyMessageLimit } = bulkTelegramDailyLimitSchema.parse(req.body)
  const updated = await inTransaction(async (client) => {
    const placeholders = accountIds.map((_, index) => `$${index + 1}`).join(', ')
    const accounts = await client.query<{ id: string }>(
      `SELECT id FROM telegram_accounts WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      accountIds,
    )
    if (accounts.rowCount !== accountIds.length) throw new HttpError(404, 'One or more selected Telegram accounts were not found.')
    await client.query(
      `UPDATE telegram_accounts SET daily_message_limit = $${accountIds.length + 1}, updated_at = now()
       WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      [...accountIds, dailyMessageLimit],
    )
    await writeActivity(client, req.user!.id, 'telegram_account.daily_limit_bulk_updated', 'telegram_account', null, `Set daily message limit to ${dailyMessageLimit} for ${accountIds.length} Telegram accounts`)
    return accountIds.length
  })
  res.json({ updated })
})

app.post('/api/telegram-accounts/import', requireRoles('admin'), async (req: ApiRequest, res) => {
  const input = telegramAccountImportSchema.parse(req.body)
  const phoneNumbers = [...new Set(input.phoneNumbers)]
  const result = await inTransaction(async (client) => {
    const placeholders = phoneNumbers.map((_, index) => `$${index + 1}`).join(', ')
    const existing = await client.query<{ phone_number: string | null }>(
      `SELECT phone_number FROM telegram_accounts
       WHERE deleted_at IS NULL AND phone_number IN (${placeholders})`,
      phoneNumbers,
    )
    const existingNumbers = new Set(
      existing.rows.flatMap((account) => account.phone_number ? [account.phone_number] : []),
    )
    let imported = 0
    for (const phoneNumber of phoneNumbers) {
      if (existingNumbers.has(phoneNumber)) continue
      await client.query(
        `INSERT INTO telegram_accounts (id, account_name, phone_number, status, connection_status)
         VALUES ($1, $2, $3, 'authentication_required', 'disconnected')`,
        [randomUUID(), phoneNumber, phoneNumber],
      )
      imported += 1
    }
    const skipped = input.phoneNumbers.length - imported
    if (imported > 0) {
      await writeActivity(
        client,
        req.user!.id,
        'telegram_account.imported',
        'telegram_account',
        null,
        `Imported ${imported} disconnected Telegram account record(s) from ZIP filenames`,
      )
    }
    return { imported, skipped }
  })
  res.status(201).json(result)
})

app.post('/api/telegram-accounts', requireRoles('admin'), async (req: ApiRequest, res) => {
  const input = telegramAccountSchema.parse(req.body)
  const account = await inTransaction(async (client) => {
    const duplicate = await client.query(
      'SELECT 1 FROM telegram_accounts WHERE phone_number = $1 AND deleted_at IS NULL LIMIT 1',
      [input.phoneNumber],
    )
    if (duplicate.rowCount) throw new HttpError(409, 'An account with this phone number already exists.')
    const { rows } = await client.query<TelegramAccountDbRow>(
      `INSERT INTO telegram_accounts (id, account_name, phone_number, status, connection_status)
       VALUES ($1, $2, $3, 'authentication_required', 'disconnected')
       RETURNING id, account_name, phone_number, telegram_user_id, username, status, connection_status,
         daily_message_limit, messages_sent_today, total_messages_sent, last_activity_at, created_at`,
      [randomUUID(), input.accountName, input.phoneNumber],
    )
    await writeActivity(client, req.user!.id, 'telegram_account.created', 'telegram_account', rows[0].id, `Added Telegram account ${input.accountName}; authentication is required`)
    return rows[0]
  })
  res.status(201).json({
    id: account.id, accountName: account.account_name, phoneNumber: account.phone_number ?? '',
    telegramUserId: account.telegram_user_id ?? '', username: account.username ?? '',
    status: account.status, connectionStatus: account.connection_status,
    dailyMessageLimit: account.daily_message_limit, messagesSentToday: account.messages_sent_today,
    totalMessagesSent: account.total_messages_sent, lastActivityAt: account.last_activity_at ?? '',
    hasSession: false,
    createdAt: account.created_at,
  })
})

app.post('/api/telegram-accounts/:id/connect', requireRoles('admin'), telegramAuthLimiter, async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const account = await pool.query<{ phone_number: string | null }>(
    'SELECT phone_number FROM telegram_accounts WHERE id = $1 AND deleted_at IS NULL',
    [id],
  )
  if (!account.rows[0]) throw new HttpError(404, 'Telegram account not found.')
  if (!account.rows[0].phone_number) throw new HttpError(400, 'Add a phone number before connecting this account.')

  const restored = await connectSavedTelegramAccount(id)
  if (restored) {
    await inTransaction(async (client) => {
      await client.query(
        `UPDATE telegram_accounts SET telegram_user_id = $2, username = $3, status = 'active',
           connection_status = 'connected', last_activity_at = now(),
           inbox_sync_started_at = COALESCE(inbox_sync_started_at, now()), updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL`,
        [id, restored.telegramUserId, restored.username || null],
      )
      await writeActivity(client, req.user!.id, 'telegram_account.connected', 'telegram_account', id, 'Reconnected Telegram account using its saved session')
    })
    res.json({ state: 'connected', username: restored.username })
    return
  }

  const login = await beginTelegramLogin(id, account.rows[0].phone_number)
  await pool.query(
    `UPDATE telegram_accounts SET status = 'connecting', connection_status = 'disconnected', updated_at = now()
     WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  )
  res.status(202).json({ state: 'code_sent', deliveryMethod: login.deliveryMethod })
})

app.post('/api/telegram-accounts/:id/verify', requireRoles('admin'), telegramAuthLimiter, async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const input = z.object({
    code: z.string().trim().min(1).max(16).optional(),
    password: z.string().min(1).max(200).optional(),
  }).refine((value) => Boolean(value.code || value.password), 'Enter the Telegram login code or two-step verification password.').parse(req.body)
  const result = await verifyTelegramLogin(id, input.code, input.password)
  if (result.requiresPassword) {
    res.status(202).json({ state: 'password_required' })
    return
  }

  try {
    await inTransaction(async (client) => {
      const update = await client.query(
        `UPDATE telegram_accounts SET telegram_user_id = $2, username = $3, status = 'active',
           connection_status = 'connected', last_activity_at = now(),
           inbox_sync_started_at = COALESCE(inbox_sync_started_at, now()), updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL`,
        [id, result.telegramUserId, result.username || null],
      )
      if (!update.rowCount) throw new HttpError(404, 'Telegram account not found.')
      await client.query(
        `INSERT INTO telegram_account_sessions (id, account_id, encrypted_session, encryption_key_version)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(account_id) DO UPDATE SET encrypted_session = excluded.encrypted_session,
           encryption_key_version = excluded.encryption_key_version, updated_at = now()`,
        [randomUUID(), id, result.encryptedSession, result.keyVersion],
      )
      await writeActivity(client, req.user!.id, 'telegram_account.connected', 'telegram_account', id, 'Connected Telegram account')
    })
    activateTelegramSession(id)
  } catch (error) {
    await cancelTelegramLogin(id)
    throw error
  }
  res.json({ state: 'connected', username: result.username })
})

app.post('/api/telegram-accounts/:id/cancel-login', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  await cancelTelegramLogin(id)
  await pool.query(
    `UPDATE telegram_accounts SET status = 'authentication_required', connection_status = 'disconnected', updated_at = now()
     WHERE id = $1 AND deleted_at IS NULL AND status = 'connecting'`,
    [id],
  )
  res.status(204).end()
})

app.post('/api/telegram-accounts/:id/disconnect', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const account = await pool.query<{ account_name: string }>(
    'SELECT account_name FROM telegram_accounts WHERE id = $1 AND deleted_at IS NULL',
    [id],
  )
  if (!account.rows[0]) throw new HttpError(404, 'Telegram account not found.')
  await disconnectTelegramAccount(id)
  await inTransaction(async (client) => {
    const savedSession = await client.query('SELECT 1 FROM telegram_account_sessions WHERE account_id = $1', [id])
    await client.query(
      `UPDATE telegram_accounts SET status = $2, connection_status = 'disconnected', updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL`,
      [id, savedSession.rowCount ? 'inactive' : 'authentication_required'],
    )
    await client.query(
      `UPDATE campaigns SET status = 'paused', updated_at = now()
       WHERE status IN ('scheduled', 'running')
         AND id IN (SELECT campaign_id FROM campaign_accounts WHERE account_id = $1)
         AND NOT EXISTS (
           SELECT 1 FROM campaign_accounts other_ca
           JOIN telegram_accounts other_a ON other_a.id = other_ca.account_id
           JOIN telegram_account_sessions other_s ON other_s.account_id = other_a.id
           WHERE other_ca.campaign_id = campaigns.id AND other_ca.account_id != $1
             AND other_a.deleted_at IS NULL AND other_a.connection_status = 'connected'
             AND other_a.status IN ('active', 'cooldown')
         )`,
      [id],
    )
    await writeActivity(client, req.user!.id, 'telegram_account.disconnected', 'telegram_account', id, `Disconnected Telegram account ${account.rows[0].account_name}`)
  })
  res.status(204).end()
})

app.delete('/api/telegram-accounts/:id', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  await disconnectTelegramAccount(id)
  await inTransaction(async (client) => {
    const result = await client.query(
      `UPDATE telegram_accounts
       SET deleted_at = now(), updated_at = now(), enabled = false, telegram_user_id = NULL,
         status = 'disconnected', connection_status = 'disconnected'
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING account_name`,
      [id],
    )
    if (!result.rowCount) throw new HttpError(404, 'Telegram account not found.')
    await client.query(
      `UPDATE campaigns SET status = 'paused', updated_at = now()
       WHERE status IN ('scheduled', 'running')
         AND id IN (SELECT campaign_id FROM campaign_accounts WHERE account_id = $1)
         AND NOT EXISTS (
           SELECT 1 FROM campaign_accounts other_ca
           JOIN telegram_accounts other_a ON other_a.id = other_ca.account_id
           JOIN telegram_account_sessions other_s ON other_s.account_id = other_a.id
           WHERE other_ca.campaign_id = campaigns.id AND other_ca.account_id != $1
             AND other_a.deleted_at IS NULL AND other_a.connection_status = 'connected'
             AND other_a.status IN ('active', 'cooldown')
         )`,
      [id],
    )
    await client.query('DELETE FROM telegram_account_sessions WHERE account_id = $1', [id])
    await client.query('UPDATE account_proxy_bindings SET unbound_at = now() WHERE account_id = $1 AND unbound_at IS NULL', [id])
    await writeActivity(client, req.user!.id, 'telegram_account.deleted', 'telegram_account', id, `Removed Telegram account ${result.rows[0].account_name}`)
  })
  res.status(204).end()
})

app.get('/api/warmup', requireRoles('admin'), async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT a.id AS account_id, a.account_name, a.phone_number, a.status AS account_status,
      a.connection_status,
      CASE WHEN a.messages_sent_today_date = date('now') THEN a.messages_sent_today ELSE 0 END AS messages_sent_today,
      a.daily_message_limit, a.total_messages_sent,
      a.last_activity_at, p.id AS plan_id, p.starts_on, p.initial_daily_limit,
      p.target_daily_limit, p.daily_increment, p.status AS plan_status
    FROM telegram_accounts a
    LEFT JOIN warmup_plans p ON p.account_id = a.id AND p.status != 'completed'
    WHERE a.deleted_at IS NULL
    ORDER BY a.created_at DESC
  `)
  res.json(rows.map((row) => ({
    id: row.account_id,
    accountName: row.account_name,
    phoneNumber: row.phone_number ?? '',
    status: row.account_status,
    connectionStatus: row.connection_status,
    messagesSentToday: row.messages_sent_today,
    dailyMessageLimit: row.daily_message_limit,
    totalMessagesSent: row.total_messages_sent,
    lastActivityAt: row.last_activity_at ?? '',
    plan: row.plan_id ? {
      id: row.plan_id,
      startsOn: row.starts_on,
      initialDailyLimit: row.initial_daily_limit,
      targetDailyLimit: row.target_daily_limit,
      dailyIncrement: row.daily_increment,
      status: row.plan_status,
    } : null,
  })))
})

app.post('/api/warmup/plans', requireRoles('admin'), async (req: ApiRequest, res) => {
  const input = warmupPlanSchema.parse(req.body)
  const plan = await inTransaction(async (client) => {
    const account = await client.query<{ account_name: string }>(
      'SELECT account_name FROM telegram_accounts WHERE id = $1 AND deleted_at IS NULL',
      [input.accountId],
    )
    if (!account.rowCount) throw new HttpError(404, 'Telegram account not found.')
    const existing = await client.query(
      "SELECT 1 FROM warmup_plans WHERE account_id = $1 AND status IN ('planned', 'active', 'paused') LIMIT 1",
      [input.accountId],
    )
    if (existing.rowCount) throw new HttpError(409, 'This account already has an open warm-up plan.')
    const created = await client.query<{
      id: string; account_id: string; starts_on: string; initial_daily_limit: number;
      target_daily_limit: number; daily_increment: number; status: string
    }>(
      `INSERT INTO warmup_plans (id, account_id, starts_on, initial_daily_limit, target_daily_limit, daily_increment, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, account_id, starts_on, initial_daily_limit, target_daily_limit, daily_increment, status`,
      [randomUUID(), input.accountId, input.startsOn, input.initialDailyLimit, input.targetDailyLimit, input.dailyIncrement, req.user!.id],
    )
    await writeActivity(client, req.user!.id, 'warmup_plan.created', 'warmup_plan', created.rows[0].id, `Created an advisory warm-up plan for ${account.rows[0].account_name}`)
    return created.rows[0]
  })
  res.status(201).json({
    id: plan.id, accountId: plan.account_id, startsOn: plan.starts_on,
    initialDailyLimit: plan.initial_daily_limit, targetDailyLimit: plan.target_daily_limit,
    dailyIncrement: plan.daily_increment, status: plan.status,
  })
})

app.patch('/api/warmup/plans/:id', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const { status } = z.object({ status: z.enum(['active', 'paused', 'completed']) }).parse(req.body)
  await inTransaction(async (client) => {
    const changed = await client.query<{ account_name: string }>(
      `UPDATE warmup_plans SET status = $2, updated_at = now()
       WHERE id = $1 AND status != 'completed'
       RETURNING (SELECT account_name FROM telegram_accounts WHERE id = account_id) AS account_name`,
      [id, status],
    )
    if (!changed.rowCount) throw new HttpError(404, 'Open warm-up plan not found.')
    await writeActivity(client, req.user!.id, `warmup_plan.${status}`, 'warmup_plan', id, `Set warm-up plan for ${changed.rows[0].account_name} to ${status}`)
  })
  res.status(204).end()
})

app.post('/api/phone-checker/check', requireRoles('admin', 'campaign_manager'), async (req, res) => {
  const input = phoneCheckSchema.parse(req.body)
  const [recipients, suppressions] = await Promise.all([
    pool.query<{ phone_number: string }>('SELECT phone_number FROM recipients WHERE deleted_at IS NULL AND phone_number IS NOT NULL'),
    pool.query<{ normalized_value: string }>("SELECT normalized_value FROM suppression_list WHERE identifier_type = 'phone'"),
  ])
  const existing = new Set([...recipients.rows.map((row) => row.phone_number), ...suppressions.rows.map((row) => row.normalized_value)]
    .map(normalizePhoneNumber).filter(Boolean))
  const seen = new Set<string>()
  const results = input.phoneNumbers.map((value) => {
    const normalized = normalizePhoneNumber(value)
    if (!normalized) return { input: value, normalized: '', valid: false, duplicate: false, reason: 'Use international E.164 format, such as +15551234567.' }
    const duplicate = existing.has(normalized) || seen.has(normalized)
    seen.add(normalized)
    return { input: value, normalized, valid: true, duplicate, reason: duplicate ? 'Already present in this list, recipients, or suppression records.' : 'Valid international number format.' }
  })
  res.json({
    checked: results.length,
    valid: results.filter((item) => item.valid).length,
    duplicates: results.filter((item) => item.duplicate).length,
    invalid: results.filter((item) => !item.valid).length,
    items: results,
  })
})

app.get('/api/message-templates', async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT t.id, t.name, t.category, t.body, t.created_at, t.updated_at,
      u.name AS created_by_name
    FROM message_templates t
    LEFT JOIN users u ON u.id = t.created_by
    WHERE t.deleted_at IS NULL
    ORDER BY t.updated_at DESC
    LIMIT 500
  `)
  res.json(rows.map((row) => ({
    id: row.id, name: row.name, category: row.category, body: row.body,
    createdAt: row.created_at, updatedAt: row.updated_at, createdBy: row.created_by_name ?? '',
  })))
})

app.post('/api/message-templates', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const input = templateSchema.parse(req.body)
  const created = await inTransaction(async (client) => {
    const { rows } = await client.query<{
      id: string; name: string; category: string; body: string; created_at: string; updated_at: string
    }>(
      `INSERT INTO message_templates (id, name, category, body, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, category, body, created_at, updated_at`,
      [randomUUID(), input.name, input.category, input.body, req.user!.id],
    )
    await writeActivity(client, req.user!.id, 'message_template.created', 'message_template', rows[0].id, `Created message template ${input.name}`)
    return rows[0]
  })
  res.status(201).json({
    id: created.id, name: created.name, category: created.category, body: created.body,
    createdAt: created.created_at, updatedAt: created.updated_at,
  })
})

app.put('/api/message-templates/:id', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const input = templateSchema.parse(req.body)
  await inTransaction(async (client) => {
    const changed = await client.query(
      `UPDATE message_templates SET name = $2, category = $3, body = $4, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL`,
      [id, input.name, input.category, input.body],
    )
    if (!changed.rowCount) throw new HttpError(404, 'Message template not found.')
    await writeActivity(client, req.user!.id, 'message_template.updated', 'message_template', id, `Updated message template ${input.name}`)
  })
  res.status(204).end()
})

app.delete('/api/message-templates/:id', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  await inTransaction(async (client) => {
    const deleted = await client.query(
      `UPDATE message_templates SET deleted_at = now(), updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL RETURNING name`,
      [id],
    )
    if (!deleted.rowCount) throw new HttpError(404, 'Message template not found.')
    await writeActivity(client, req.user!.id, 'message_template.deleted', 'message_template', id, `Deleted message template ${deleted.rows[0].name}`)
  })
  res.status(204).end()
})

app.get('/api/roles', requireRoles('super_admin'), async (_req, res) => {
  const { rows } = await pool.query('SELECT id, name, description FROM roles ORDER BY name')
  res.json(rows.map((row) => ({ id: row.id, name: row.name, description: row.description })))
})

app.get('/api/users', requireRoles('super_admin'), async (_req, res) => {
  const { rows } = await pool.query<{
    id: string; email: string; name: string; status: string; last_login_at: string | null;
    created_at: string; role_id: string | null; role_name: string | null
  }>(`
    SELECT u.id, u.email, u.name, u.status, u.last_login_at, u.created_at,
      r.id AS role_id, r.name AS role_name
    FROM users u
    LEFT JOIN user_roles ur ON ur.user_id = u.id
    LEFT JOIN roles r ON r.id = ur.role_id
    WHERE u.deleted_at IS NULL
    ORDER BY u.created_at DESC
  `)
  const users = new Map<string, {
    id: string; email: string; name: string; status: string; lastLoginAt: string; createdAt: string;
    roles: { id: string; name: string }[]
  }>()
  for (const row of rows) {
    let user = users.get(row.id)
    if (!user) {
      user = {
        id: row.id, email: row.email, name: row.name, status: row.status,
        lastLoginAt: row.last_login_at ?? '', createdAt: row.created_at, roles: [],
      }
      users.set(row.id, user)
    }
    if (row.role_id && row.role_name) user.roles.push({ id: row.role_id, name: row.role_name })
  }
  res.json([...users.values()])
})

app.post('/api/users', requireRoles('super_admin'), async (req: ApiRequest, res) => {
  const input = userCreateSchema.parse(req.body)
  const role = await pool.query<{ name: string }>('SELECT name FROM roles WHERE id = $1', [input.roleId])
  if (!role.rowCount) throw new HttpError(400, 'Choose an existing role.')
  const passwordHash = await bcrypt.hash(input.password, 12)
  const created = await inTransaction(async (client) => {
    const { rows } = await client.query<{
      id: string; email: string; name: string; status: string; created_at: string
    }>(
      `INSERT INTO users (id, email, name, password_hash)
       VALUES ($1, lower($2), $3, $4) RETURNING id, email, name, status, created_at`,
      [randomUUID(), input.email, input.name, passwordHash],
    )
    await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [rows[0].id, input.roleId])
    await writeActivity(client, req.user!.id, 'user.created', 'user', rows[0].id, `Created user ${rows[0].email} with role ${role.rows[0].name}`)
    return rows[0]
  })
  res.status(201).json({
    id: created.id, email: created.email, name: created.name, status: created.status,
    createdAt: created.created_at, roles: [{ id: input.roleId, name: role.rows[0].name }],
  })
})

app.patch('/api/users/:id', requireRoles('super_admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const input = userUpdateSchema.parse(req.body)
  const role = await pool.query<{ name: string }>('SELECT name FROM roles WHERE id = $1', [input.roleId])
  if (!role.rowCount) throw new HttpError(400, 'Choose an existing role.')
  const passwordHash = input.password ? await bcrypt.hash(input.password, 12) : null
  await inTransaction(async (client) => {
    const current = await client.query<{ status: string; role_name: string; email: string }>(
      `SELECT u.status, u.email, r.name AS role_name
       FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
       WHERE u.id = $1 AND u.deleted_at IS NULL LIMIT 1`,
      [id],
    )
    if (!current.rowCount) throw new HttpError(404, 'User not found.')
    if (id === req.user!.id && (input.status !== 'active' || role.rows[0].name !== 'super_admin')) {
      throw new HttpError(400, 'You cannot disable or demote your own active administrator account.')
    }
    if (current.rows[0].role_name === 'super_admin'
      && (input.status !== 'active' || role.rows[0].name !== 'super_admin')) {
      const activeAdmins = await client.query<{ count: number }>(
        `SELECT count(*) AS count FROM users u
         JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
         WHERE r.name = 'super_admin' AND u.status = 'active' AND u.deleted_at IS NULL`,
      )
      if (Number(activeAdmins.rows[0].count) <= 1) throw new HttpError(409, 'At least one active super administrator must remain.')
    }
    await client.query(
      `UPDATE users SET name = $2, status = $3,
         password_hash = COALESCE($4, password_hash), updated_at = now()
       WHERE id = $1`,
      [id, input.name, input.status, passwordHash],
    )
    await client.query('DELETE FROM user_roles WHERE user_id = $1', [id])
    await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [id, input.roleId])
    if (passwordHash || input.status !== 'active' || current.rows[0].role_name !== role.rows[0].name) {
      if (id === req.user!.id) {
        await client.query(
          'UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND token_hash != $2',
          [id, hashToken(req.cookies.telecrm_session as string)],
        )
      } else {
        await client.query('UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id])
      }
    }
    await writeActivity(client, req.user!.id, 'user.updated', 'user', id, `Updated user ${current.rows[0].email}`)
  })
  res.status(204).end()
})

app.get('/api/agent-links', requireRoles('admin'), async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT l.id, l.code, l.title, l.view_count, l.lead_count, l.created_at,
      u.id AS agent_user_id, u.name AS agent_name, u.email AS agent_email
    FROM agent_links l JOIN users u ON u.id = l.agent_user_id
    WHERE l.revoked_at IS NULL
    ORDER BY l.created_at DESC
    LIMIT 500
  `)
  res.json(rows.map((row) => ({
    id: row.id, code: row.code, title: row.title, viewCount: row.view_count,
    leadCount: row.lead_count, createdAt: row.created_at,
    agent: { id: row.agent_user_id, name: row.agent_name, email: row.agent_email },
  })))
})

app.get('/api/agent-links/agents', requireRoles('admin'), async (_req, res) => {
  const { rows } = await pool.query(
    "SELECT id, name, email FROM users WHERE status = 'active' AND deleted_at IS NULL ORDER BY name",
  )
  res.json(rows)
})

app.post('/api/agent-links', requireRoles('admin'), async (req: ApiRequest, res) => {
  const input = agentLinkSchema.parse(req.body)
  const agent = await pool.query<{ name: string }>(
    "SELECT name FROM users WHERE id = $1 AND status = 'active' AND deleted_at IS NULL",
    [input.agentUserId],
  )
  if (!agent.rowCount) throw new HttpError(400, 'Choose an active agent user.')
  const created = await inTransaction(async (client) => {
    const { rows } = await client.query<{
      id: string; code: string; title: string; view_count: number; lead_count: number; created_at: string
    }>(
      `INSERT INTO agent_links (id, code, title, agent_user_id, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, code, title, view_count, lead_count, created_at`,
      [randomUUID(), randomBytes(9).toString('base64url'), input.title, input.agentUserId, req.user!.id],
    )
    await writeActivity(client, req.user!.id, 'agent_link.created', 'agent_link', rows[0].id, `Created referral link for ${agent.rows[0].name}`)
    return rows[0]
  })
  res.status(201).json({
    id: created.id, code: created.code, title: created.title,
    viewCount: created.view_count, leadCount: created.lead_count,
    createdAt: created.created_at, agent: { id: input.agentUserId, name: agent.rows[0].name },
  })
})

app.delete('/api/agent-links/:id', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  await inTransaction(async (client) => {
    const revoked = await client.query(
      `UPDATE agent_links SET revoked_at = now()
       WHERE id = $1 AND revoked_at IS NULL RETURNING title`,
      [id],
    )
    if (!revoked.rowCount) throw new HttpError(404, 'Agent link not found.')
    await writeActivity(client, req.user!.id, 'agent_link.revoked', 'agent_link', id, `Revoked referral link ${revoked.rows[0].title}`)
  })
  res.status(204).end()
})

app.get('/api/inbox/conversations', requireRoles('admin', 'campaign_manager'), async (_req, res) => {
  const pagination = z.object({
    limit: z.coerce.number().int().min(1).max(200).default(200),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  }).parse(_req.query)
  const scope = `
    FROM conversations c
    JOIN telegram_accounts a ON a.id = c.account_id AND a.deleted_at IS NULL
    WHERE c.account_id IS NOT NULL AND c.telegram_peer_id != ''
      AND a.inbox_sync_started_at IS NOT NULL
      AND julianday(c.last_message_at) >= julianday(a.inbox_sync_started_at)
  `
  const total = await pool.query<{ count: number }>(`SELECT count(*) AS count ${scope}`)
  const { rows } = await pool.query<{
    id: string
    telegram_peer_id: string
    unread_count: number
    last_message_at: string | null
    telegram_title: string | null
    telegram_username: string | null
    account_id: string
    account_name: string
    last_message: string | null
  }>(`
    SELECT c.id, c.telegram_peer_id, c.unread_count, c.last_message_at,
      c.telegram_title, c.telegram_username, a.id AS account_id, a.account_name,
      (SELECT body FROM conversation_messages m WHERE m.conversation_id = c.id ORDER BY m.sent_at DESC LIMIT 1) AS last_message
    ${scope}
    ORDER BY CASE WHEN c.unread_count > 0 THEN 0 ELSE 1 END,
      datetime(c.last_message_at) DESC, c.updated_at DESC
    LIMIT $1 OFFSET $2
  `, [pagination.limit, pagination.offset])
  res.json({
    items: rows.map((row) => ({
      id: row.id, peerId: row.telegram_peer_id, unreadCount: row.unread_count,
      lastMessageAt: row.last_message_at ?? '', lastMessage: row.last_message ?? '',
      accountId: row.account_id, accountName: row.account_name,
      username: row.telegram_username ?? '', title: row.telegram_title ?? '',
    })),
    total: total.rows[0]?.count ?? 0,
  })
})

app.post('/api/inbox/sync', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const { accountId } = z.object({ accountId: uuidSchema }).parse(req.body)
  const account = await pool.query<{ account_name: string; inbox_sync_started_at: string }>(
    `UPDATE telegram_accounts
     SET inbox_sync_started_at = COALESCE(inbox_sync_started_at, now())
     WHERE id = $1 AND deleted_at IS NULL
     RETURNING account_name, inbox_sync_started_at`,
    [accountId],
  )
  if (!account.rowCount) throw new HttpError(404, 'Telegram account not found.')
  const inboxStartedAt = account.rows[0].inbox_sync_started_at
  const dialogs = await listTelegramInboxDialogs(accountId, inboxStartedAt)
  await inTransaction(async (client) => {
    for (const dialog of dialogs) {
      const recipients = await client.query<{ id: string }>(
        `SELECT id FROM recipients
         WHERE deleted_at IS NULL AND (
           telegram_user_id = $1 OR ($2 != '' AND lower(telegram_username) = lower($2))
         ) LIMIT 1`,
        [dialog.peerId, dialog.username],
      )
      const existing = await client.query<{ id: string }>(
        'SELECT id FROM conversations WHERE account_id = $1 AND telegram_peer_id = $2 LIMIT 1',
        [accountId, dialog.peerId],
      )
      const conversationId = existing.rows[0]?.id ?? randomUUID()
      if (existing.rowCount) {
        await client.query(
          `UPDATE conversations SET recipient_id = COALESCE($2, recipient_id), telegram_title = $3,
             telegram_username = $4, unread_count = $5,
             last_message_at = COALESCE(NULLIF($6, ''), last_message_at), updated_at = now()
           WHERE id = $1`,
          [conversationId, recipients.rows[0]?.id ?? null, dialog.title, dialog.username, dialog.unreadCount, dialog.lastMessageAt],
        )
      } else {
        await client.query(
          `INSERT INTO conversations (id, account_id, recipient_id, telegram_peer_id, telegram_title, telegram_username, unread_count, last_message_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULLIF($8, ''))`,
          [conversationId, accountId, recipients.rows[0]?.id ?? null, dialog.peerId, dialog.title, dialog.username, dialog.unreadCount, dialog.lastMessageAt],
        )
      }
      if (dialog.lastMessageId) {
        await client.query(
          `INSERT INTO conversation_messages (id, conversation_id, direction, body, telegram_message_id, sent_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING`,
          [randomUUID(), conversationId, dialog.lastMessageDirection, dialog.lastMessage, dialog.lastMessageId, dialog.lastMessageAt || new Date().toISOString()],
        )
      }
    }
    await client.query(
      `UPDATE telegram_accounts SET status = 'active', connection_status = 'connected',
         last_activity_at = now(), updated_at = now()
       WHERE id = $1`,
      [accountId],
    )
    await writeActivity(client, req.user!.id, 'inbox.synced', 'telegram_account', accountId, `Synced ${dialogs.length} private conversations from ${account.rows[0].account_name}`)
  })
  res.json({ synced: dialogs.length })
})

app.get('/api/inbox/conversations/:id/messages', requireRoles('admin', 'campaign_manager'), async (req, res) => {
  const id = uuidSchema.parse(req.params.id)
  const conversation = await pool.query<{ account_id: string; telegram_peer_id: string; inbox_sync_started_at: string }>(
    `SELECT c.account_id, c.telegram_peer_id, a.inbox_sync_started_at
     FROM conversations c
     JOIN telegram_accounts a ON a.id = c.account_id AND a.deleted_at IS NULL
     WHERE c.id = $1 AND c.telegram_peer_id != ''`,
    [id],
  )
  if (!conversation.rows[0]) throw new HttpError(404, 'Conversation not found.')
  const { account_id: accountId, telegram_peer_id: peerId, inbox_sync_started_at: inboxStartedAt } = conversation.rows[0]
  const messages = await getTelegramInboxMessages(accountId, peerId, inboxStartedAt)
  await markTelegramInboxRead(accountId, peerId)
  await inTransaction(async (client) => {
    for (const message of messages) {
      await client.query(
        `INSERT INTO conversation_messages (id, conversation_id, direction, body, telegram_message_id, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
        [randomUUID(), id, message.direction, message.body, message.id, message.sentAt],
      )
    }
    await client.query(
      `UPDATE conversations SET unread_count = 0, last_message_at = (
         SELECT max(sent_at) FROM conversation_messages WHERE conversation_id = $1
       ), updated_at = now() WHERE id = $1`,
      [id],
    )
    await client.query('UPDATE conversation_messages SET read_at = now() WHERE conversation_id = $1 AND direction = \'incoming\' AND read_at IS NULL', [id])
  })
  const saved = await pool.query(
    `SELECT id, direction, body, sent_at FROM conversation_messages
     WHERE conversation_id = $1 AND julianday(sent_at) >= julianday($2)
     ORDER BY sent_at ASC LIMIT 500`,
    [id, inboxStartedAt],
  )
  res.json(saved.rows.map((row) => ({
    id: row.id, direction: row.direction, body: row.body, sentAt: row.sent_at,
  })))
})

app.post('/api/inbox/conversations/:id/reply', requireRoles('admin', 'campaign_manager'), telegramReplyLimiter, async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const { body } = z.object({ body: z.string().trim().min(1).max(4096) }).parse(req.body)
  const conversation = await pool.query<{ account_id: string; telegram_peer_id: string }>(
    'SELECT account_id, telegram_peer_id FROM conversations WHERE id = $1 AND telegram_peer_id != \'\'' ,
    [id],
  )
  if (!conversation.rows[0]) throw new HttpError(404, 'Conversation not found.')
  const result = await sendTelegramInboxMessage(conversation.rows[0].account_id, conversation.rows[0].telegram_peer_id, body)
  const message = await inTransaction(async (client) => {
    const inserted = await client.query(
      `INSERT INTO conversation_messages (id, conversation_id, direction, body, telegram_message_id, sent_by, sent_at)
       VALUES ($1, $2, 'outgoing', $3, $4, $5, $6)
       RETURNING id, direction, body, sent_at`,
      [randomUUID(), id, result.body, result.id, req.user!.id, result.sentAt],
    )
    await client.query(
      `UPDATE conversations SET last_message_at = $2, updated_at = now() WHERE id = $1`,
      [id, result.sentAt],
    )
    await client.query(
      `UPDATE telegram_accounts SET messages_sent_today = CASE
           WHEN messages_sent_today_date = date('now') THEN messages_sent_today + 1 ELSE 1 END,
         messages_sent_today_date = date('now'), total_messages_sent = total_messages_sent + 1,
         last_activity_at = $2, updated_at = now()
       WHERE id = $1`,
      [conversation.rows[0].account_id, result.sentAt],
    )
    await writeActivity(client, req.user!.id, 'inbox.reply_sent', 'conversation', id, 'Sent a reply in the Telegram inbox')
    return inserted.rows[0]
  })
  res.status(201).json({
    id: message.id, direction: message.direction, body: message.body, sentAt: message.sent_at,
  })
})

app.get('/api/recipients', async (req, res) => {
  const search = z.string().trim().max(200).default('').parse(req.query.q ?? '')
  const { rows } = await pool.query(`
    SELECT r.id, r.first_name, r.last_name, r.phone_number, r.created_at,
      EXISTS (SELECT 1 FROM eligible_recipients er WHERE er.id = r.id) AS consent,
      (SELECT c.source
       FROM recipient_consent_records c
       WHERE c.recipient_id = r.id AND c.purpose = 'campaign_marketing'
       ORDER BY c.recorded_at DESC, c.id DESC LIMIT 1) AS consent_source
    FROM recipients r
    WHERE r.deleted_at IS NULL
      AND ($1 = '' OR lower(coalesce(r.first_name, '') || ' ' || coalesce(r.last_name, '') || ' ' || coalesce(r.phone_number, '')) LIKE '%' || lower($1) || '%')
    ORDER BY r.created_at DESC
    LIMIT 1000
  `, [search])
  res.json(rows.map((row) => ({
    id: row.id, name: [row.first_name, row.last_name].filter(Boolean).join(' '),
    phoneNumber: row.phone_number ?? '',
    consent: Boolean(row.consent), consentSource: row.consent_source ?? '',
    addedAt: row.created_at,
  })))
})

app.post('/api/recipients', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const input = recipientSchema.parse(req.body)
  if (input.consent && !input.consentSource) throw new HttpError(400, 'A consent source is required when recording opt-in.')
  const recipient = await inTransaction(async (client) => {
    const duplicate = await client.query(
      'SELECT 1 FROM recipients WHERE phone_number = $1 AND deleted_at IS NULL LIMIT 1',
      [input.phoneNumber],
    )
    if (duplicate.rowCount) throw new HttpError(409, 'A recipient with this phone number already exists.')
    const { rows } = await client.query<RecipientDbRow>(
      `INSERT INTO recipients (id, first_name, phone_number, source)
       VALUES ($1, $2, $3, 'manual')
       RETURNING id, first_name, last_name, telegram_username, phone_number, country, created_at`,
      [randomUUID(), input.name, input.phoneNumber],
    )
    const row = rows[0]
    if (input.consent) {
      await client.query(
        `INSERT INTO recipient_consent_records (id, recipient_id, purpose, status, source, recorded_by)
         VALUES ($1, $2, 'campaign_marketing', 'granted', $3, $4)`,
        [randomUUID(), row.id, input.consentSource, req.user!.id],
      )
    }
    await writeActivity(client, req.user!.id, 'recipient.created', 'recipient', row.id, 'Added recipient contact')
    return row
  })
  res.status(201).json({
    id: recipient.id, name: recipient.first_name, phoneNumber: recipient.phone_number,
    consent: input.consent, consentSource: input.consentSource, addedAt: recipient.created_at,
  })
})

app.post('/api/recipients/import', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const input = importRecipientSchema.parse(req.body)
  const result = await inTransaction(async (client) => {
    const importRecord = await client.query<{ id: string }>(
      `INSERT INTO recipient_imports (id, imported_by, file_name, status, total_rows)
       VALUES ($1, $2, $3, 'pending', $4) RETURNING id`,
      [randomUUID(), req.user!.id, input.fileName, input.rows.length],
    )
    let imported = 0
    for (const [index, row] of input.rows.entries()) {
      const duplicate = await client.query(
        'SELECT 1 FROM recipients WHERE phone_number = $1 AND deleted_at IS NULL LIMIT 1',
        [row.phoneNumber],
      )
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO recipients (id, first_name, phone_number, source)
         SELECT $1, $2, $3, 'csv_import'
         WHERE $4 = 0
         ON CONFLICT DO NOTHING RETURNING id`,
        [randomUUID(), row.name, row.phoneNumber, duplicate.rowCount],
      )
      const recipientId = inserted.rows[0]?.id ?? null
      let errorMessage = ''
      if (recipientId) {
        imported += 1
        if (row.consent && row.consentSource) {
          await client.query(
            `INSERT INTO recipient_consent_records (id, recipient_id, purpose, status, source, recorded_by)
             VALUES ($1, $2, 'campaign_marketing', 'granted', $3, $4)`,
            [randomUUID(), recipientId, row.consentSource || `CSV import: ${input.fileName}`, req.user!.id],
          )
        }
      } else {
        errorMessage = 'Duplicate phone number.'
      }
      await client.query(
        `INSERT INTO recipient_import_rows (id, import_id, row_number, recipient_id, row_data, error_message)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), importRecord.rows[0].id, index + 2, recipientId, JSON.stringify(row), errorMessage],
      )
    }
    await client.query(
      `UPDATE recipient_imports SET status = 'completed', imported_rows = $2, rejected_rows = $3, completed_at = now()
       WHERE id = $1`,
      [importRecord.rows[0].id, imported, input.rows.length - imported],
    )
    await writeActivity(client, req.user!.id, 'recipient.imported', 'recipient_import', importRecord.rows[0].id, `Imported ${imported} recipients from ${input.fileName}`)
    return { imported, skipped: input.rows.length - imported, importId: importRecord.rows[0].id }
  })
  res.status(201).json(result)
})

app.patch('/api/recipients/:id/consent', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const input = z.object({ consent: z.boolean(), source: z.string().trim().min(1).max(500) }).parse(req.body)
  const changed = await inTransaction(async (client) => {
    const recipient = await client.query<{ telegram_username: string | null; telegram_user_id: string | null; phone_number: string | null }>(
      'SELECT telegram_username, telegram_user_id, phone_number FROM recipients WHERE id = $1 AND deleted_at IS NULL',
      [id],
    )
    if (!recipient.rowCount) throw new HttpError(404, 'Recipient not found.')
    const status = input.consent ? 'granted' : 'withdrawn'
    await client.query(
      `INSERT INTO recipient_consent_records (id, recipient_id, purpose, status, source, recorded_by)
       VALUES ($1, $2, 'campaign_marketing', $3, $4, $5)`,
      [randomUUID(), id, status, input.source, req.user!.id],
    )
    if (!input.consent) {
      await client.query('UPDATE recipients SET unsubscribed_at = now(), updated_at = now() WHERE id = $1', [id])
      const identifiers = [
        { type: 'telegram_user_id', value: recipient.rows[0].telegram_user_id },
        { type: 'phone', value: recipient.rows[0].phone_number },
        { type: 'telegram_username', value: recipient.rows[0].telegram_username },
      ].filter((identifier): identifier is { type: string; value: string } => Boolean(identifier.value))
      for (const identifier of identifiers) {
        await client.query(
          `INSERT INTO suppression_list (id, recipient_id, identifier_type, normalized_value, reason, source)
           VALUES ($1, $2, $3, CASE WHEN $3 = 'phone' THEN $4 ELSE lower($4) END, 'consent withdrawn', $5) ON CONFLICT DO NOTHING`,
          [randomUUID(), id, identifier.type, identifier.value, input.source],
        )
      }
      await client.query(
        `UPDATE campaigns SET review_required = true, updated_at = now()
         WHERE id IN (SELECT campaign_id FROM campaign_recipients WHERE recipient_id = $1)
           AND deleted_at IS NULL`,
        [id],
      )
    } else {
      await client.query('UPDATE recipients SET unsubscribed_at = NULL, updated_at = now() WHERE id = $1', [id])
    }
    await writeActivity(client, req.user!.id, input.consent ? 'recipient.consent_granted' : 'recipient.consent_withdrawn', 'recipient', id, `${input.consent ? 'Recorded opt-in for' : 'Revoked consent for'} recipient`)
    const eligible = await client.query('SELECT EXISTS (SELECT 1 FROM eligible_recipients WHERE id = $1) AS eligible', [id])
    return { consent: Boolean(eligible.rows[0].eligible) }
  })
  res.json(changed)
})

app.delete('/api/recipients/:id', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  await inTransaction(async (client) => {
    const result = await client.query<{ phone_number: string | null; telegram_username: string | null; telegram_user_id: string | null }>(
      'UPDATE recipients SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING phone_number, telegram_username, telegram_user_id',
      [id],
    )
    if (!result.rowCount) throw new HttpError(404, 'Recipient not found.')
    const recipient = result.rows[0]
    if (recipient.phone_number) {
      await client.query(
        `INSERT INTO suppression_list (id, recipient_id, identifier_type, normalized_value, reason, source)
         VALUES ($1, $2, 'phone', $3, 'record deleted', 'administrator') ON CONFLICT DO NOTHING`,
        [randomUUID(), id, recipient.phone_number],
      )
    }
    if (recipient.telegram_username) {
      await client.query(
        `INSERT INTO suppression_list (id, recipient_id, identifier_type, normalized_value, reason, source)
         VALUES ($1, $2, 'telegram_username', lower($3), 'record deleted', 'administrator') ON CONFLICT DO NOTHING`,
        [randomUUID(), id, recipient.telegram_username],
      )
    }
    if (recipient.telegram_user_id) {
      await client.query(
        `INSERT INTO suppression_list (id, recipient_id, identifier_type, normalized_value, reason, source)
         VALUES ($1, $2, 'telegram_user_id', $3, 'record deleted', 'administrator') ON CONFLICT DO NOTHING`,
        [randomUUID(), id, recipient.telegram_user_id],
      )
    }
    await writeActivity(client, req.user!.id, 'recipient.deleted', 'recipient', id, 'Removed recipient contact')
  })
  res.status(204).end()
})

app.post('/api/recipients/bulk-delete', requireRoles('admin'), async (req: ApiRequest, res) => {
  const { ids } = bulkRecipientDeleteSchema.parse(req.body)
  const deleted = await inTransaction(async (client) => {
    const placeholders = ids.map((_, index) => `$${index + 1}`).join(', ')
    const recipients = await client.query<{
      id: string
      phone_number: string | null
      telegram_username: string | null
      telegram_user_id: string | null
    }>(
      `SELECT id, phone_number, telegram_username, telegram_user_id
       FROM recipients WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      ids,
    )
    if (recipients.rowCount !== ids.length) throw new HttpError(404, 'One or more selected recipients were not found.')

    const suppressions = recipients.rows.flatMap((recipient) => [
      ...(recipient.phone_number ? [{ recipientId: recipient.id, type: 'phone', value: recipient.phone_number }] : []),
      ...(recipient.telegram_username ? [{ recipientId: recipient.id, type: 'telegram_username', value: recipient.telegram_username.toLowerCase() }] : []),
      ...(recipient.telegram_user_id ? [{ recipientId: recipient.id, type: 'telegram_user_id', value: recipient.telegram_user_id }] : []),
    ])
    if (suppressions.length) {
      const values: string[] = []
      const parameters: string[] = []
      for (const suppression of suppressions) {
        const offset = parameters.length
        values.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, 'record deleted', 'administrator')`)
        parameters.push(randomUUID(), suppression.recipientId, suppression.type, suppression.value)
      }
      await client.query(
        `INSERT INTO suppression_list (id, recipient_id, identifier_type, normalized_value, reason, source)
         VALUES ${values.join(', ')} ON CONFLICT DO NOTHING`,
        parameters,
      )
    }

    await client.query(
      `UPDATE recipients SET deleted_at = now(), updated_at = now()
       WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      ids,
    )
    await writeActivity(client, req.user!.id, 'recipient.bulk_deleted', 'recipient', null, `Removed ${recipients.rows.length} recipient contacts and suppressed their identifiers`)
    return recipients.rows.length
  })
  res.json({ deleted })
})

app.get('/api/campaigns', async (_req, res) => {
  const { rows } = await pool.query<CampaignDbRow & { review_required: number; recipient_count: number; sent_count: number; failed_count: number; last_failure: string | null }>(`
    SELECT c.id, c.name, c.description, c.status, c.recipient_limit, c.schedule_at, c.created_at,
      c.review_required OR EXISTS (
        SELECT 1 FROM campaign_recipients cr
        WHERE cr.campaign_id = c.id
          AND NOT EXISTS (SELECT 1 FROM eligible_recipients er WHERE er.id = cr.recipient_id)
      ) AS review_required,
      count(cr.recipient_id) AS recipient_count,
      sum(CASE WHEN cm.status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
      sum(CASE WHEN cm.status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      (SELECT cm.failure_reason FROM campaign_messages cm
       WHERE cm.campaign_id = c.id AND cm.failure_reason <> ''
       ORDER BY cm.updated_at DESC LIMIT 1) AS last_failure
    FROM campaigns c
    LEFT JOIN campaign_recipients cr ON cr.campaign_id = c.id
    LEFT JOIN campaign_messages cm ON cm.campaign_id = c.id AND cm.recipient_id = cr.recipient_id
    WHERE c.deleted_at IS NULL
    GROUP BY c.id
    ORDER BY c.created_at DESC
    LIMIT 500
  `)
  res.json(rows.map((row) => ({
    id: row.id, name: row.name, description: row.description,
    recipientCount: row.recipient_count, sentCount: row.sent_count ?? 0, failedCount: row.failed_count ?? 0,
    schedule: row.schedule_at ?? '',
    status: row.status[0].toUpperCase() + row.status.slice(1),
    reviewRequired: Boolean(row.review_required),
    lastFailure: row.last_failure ?? '',
    createdAt: row.created_at,
  })))
})

app.post('/api/campaigns', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const input = campaignSchema.parse(req.body)
  const scheduledAt = new Date(input.scheduleAt)
  if (scheduledAt.getTime() <= Date.now()) throw new HttpError(400, 'Choose a future schedule time.')
  const campaign = await inTransaction(async (client) => {
    const accountPlaceholders = input.accountIds.map((_id, index) => `$${index + 1}`).join(', ')
    const accounts = await client.query<{ id: string }>(
      `SELECT a.id FROM telegram_accounts a
       JOIN telegram_account_sessions s ON s.account_id = a.id
       WHERE a.id IN (${accountPlaceholders}) AND a.deleted_at IS NULL
         AND a.status = 'active' AND a.connection_status = 'connected'`,
      input.accountIds,
    )
    if (accounts.rowCount !== input.accountIds.length) {
      throw new HttpError(409, 'Every selected Telegram account must be connected and authenticated when scheduling.')
    }

    const recipientPlaceholders = input.recipientIds.map((_id, index) => `$${index + 1}`).join(', ')
    const eligible = await client.query<{ id: string; first_name: string; last_name: string; phone_number: string | null }>(
      `SELECT r.id, r.first_name, r.last_name, r.phone_number
       FROM recipients r JOIN eligible_recipients er ON er.id = r.id
       WHERE r.id IN (${recipientPlaceholders})`,
      input.recipientIds,
    )
    if (eligible.rowCount !== input.recipientIds.length) {
      throw new HttpError(409, 'Every selected recipient must have documented consent and not be suppressed.')
    }
    if (eligible.rows.some((recipient) => !recipient.phone_number)) {
      throw new HttpError(409, 'Every selected recipient must have an international phone number.')
    }

    const created = await client.query<CampaignDbRow>(
      `INSERT INTO campaigns (id, name, description, status, recipient_limit, schedule_at, created_by, campaign_link)
       VALUES ($1, $2, $3, 'scheduled', $4, $5, $6, $7)
       RETURNING id, name, description, status, recipient_limit, schedule_at, created_at`,
      [randomUUID(), input.name, input.description, input.recipientIds.length, scheduledAt.toISOString(), req.user!.id, input.link],
    )
    const row = created.rows[0]
    for (const accountId of input.accountIds) {
      await client.query('INSERT INTO campaign_accounts (campaign_id, account_id) VALUES ($1, $2)', [row.id, accountId])
    }
    const recipientsById = new Map(eligible.rows.map((recipient) => [recipient.id, recipient]))
    const assignments = distributeCampaignRecipients(input.recipientIds, input.accountIds)
    for (const assignment of assignments) {
      const recipient = recipientsById.get(assignment.recipientId)
      if (!recipient) throw new HttpError(409, 'Every selected recipient must have documented consent and not be suppressed.')
      await client.query(
        `INSERT INTO campaign_recipients (campaign_id, recipient_id, status)
         VALUES ($1, $2, 'queued')`,
        [row.id, recipient.id],
      )
      await client.query(
        `INSERT INTO campaign_messages (id, campaign_id, recipient_id, account_id, body, status, scheduled_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6)`,
        [randomUUID(), row.id, recipient.id, assignment.accountId, input.message, scheduledAt.toISOString()],
      )
    }
    await writeActivity(client, req.user!.id, 'campaign.created', 'campaign', row.id, `Scheduled campaign “${input.name}” for ${eligible.rows.length} consented recipients across ${input.accountIds.length} Telegram accounts`)
    return row
  })
  res.status(201).json({
    id: campaign.id, name: campaign.name, description: campaign.description,
    recipientCount: input.recipientIds.length, sentCount: 0, failedCount: 0,
    schedule: campaign.schedule_at ?? '', status: 'Scheduled', reviewRequired: false, lastFailure: '', createdAt: campaign.created_at,
  })
})

app.patch('/api/campaigns/:id/status', requireRoles('admin', 'campaign_manager'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  const input = z.object({ status: z.enum(['scheduled', 'paused', 'cancelled', 'archived']) }).parse(req.body)
  if (input.status === 'scheduled') {
    const accounts = await pool.query<{
      id: string
      status: string
      connection_status: string
      has_session: number
    }>(
      `SELECT a.id, a.status, a.connection_status,
         EXISTS (SELECT 1 FROM telegram_account_sessions s WHERE s.account_id = a.id) AS has_session
       FROM campaign_accounts ca
       JOIN telegram_accounts a ON a.id = ca.account_id
       WHERE ca.campaign_id = $1 AND a.deleted_at IS NULL
       ORDER BY CASE WHEN a.status = 'active' AND a.connection_status = 'connected' THEN 0 ELSE 1 END,
         a.created_at`,
      [id],
    )
    if (!accounts.rows.length) throw new HttpError(409, 'The campaign has no selected Telegram accounts.')
    let connected = accounts.rows.some((account) =>
      account.has_session && ['active', 'cooldown'].includes(account.status) && account.connection_status === 'connected',
    )
    for (const account of accounts.rows) {
      if (connected) break
      if (!account.has_session) continue
      try {
        const restored = await connectSavedTelegramAccount(account.id)
        if (!restored) continue
        await pool.query(
          `UPDATE telegram_accounts SET telegram_user_id = $2, username = $3, status = 'active',
             connection_status = 'connected', last_activity_at = now(),
             inbox_sync_started_at = COALESCE(inbox_sync_started_at, now()), updated_at = now()
           WHERE id = $1 AND deleted_at IS NULL`,
          [account.id, restored.telegramUserId, restored.username || null],
        )
        connected = true
      } catch (error) {
        console.warn(`Could not restore campaign Telegram account ${account.id}; trying another selected account.`, error)
      }
    }
    if (!connected) throw new HttpError(409, 'Reconnect at least one selected Telegram account before resuming.')
  }
  await inTransaction(async (client) => {
    const current = await client.query<{ name: string; status: string }>(
      'SELECT name, status FROM campaigns WHERE id = $1 AND deleted_at IS NULL',
      [id],
    )
    if (!current.rows[0]) throw new HttpError(404, 'Campaign not found.')
    if (input.status === 'paused' && !['scheduled', 'running'].includes(current.rows[0].status)) {
      throw new HttpError(409, 'Only a scheduled or running campaign can be paused.')
    }
    if (input.status === 'scheduled') {
      if (!['paused', 'cancelled'].includes(current.rows[0].status)) {
        throw new HttpError(409, 'Only a paused campaign or a cancelled campaign with a confirmed unsent message can be resumed.')
      }
      if (current.rows[0].status === 'cancelled') {
        const retryable = await client.query(
          `SELECT 1 FROM campaign_messages
           WHERE campaign_id = $1 AND status = 'failed' AND failure_reason = $2 LIMIT 1`,
          [id, TELEGRAM_RECONNECT_REQUIRED],
        )
        if (!retryable.rowCount) throw new HttpError(409, 'This cancelled campaign has no confirmed-unsent messages to retry.')
      }
      await client.query(
        `UPDATE campaign_messages SET status = 'pending', failure_reason = '', claimed_at = NULL, updated_at = now()
         WHERE campaign_id = $1 AND status = 'failed' AND failure_reason = $2`,
        [id, TELEGRAM_RECONNECT_REQUIRED],
      )
      await client.query(
        `UPDATE campaign_recipients SET status = 'queued'
         WHERE campaign_id = $1 AND status = 'failed' AND EXISTS (
           SELECT 1 FROM campaign_messages cm
           WHERE cm.campaign_id = campaign_recipients.campaign_id
             AND cm.recipient_id = campaign_recipients.recipient_id
             AND cm.status = 'pending'
         )`,
        [id],
      )
      const pending = await client.query(
        `SELECT 1 FROM campaign_messages WHERE campaign_id = $1 AND status = 'pending' LIMIT 1`,
        [id],
      )
      if (!pending.rowCount) throw new HttpError(409, 'This campaign has no pending messages to resume.')
      const connectedAccount = await client.query(
        `SELECT 1 FROM campaign_accounts ca
         JOIN telegram_accounts a ON a.id = ca.account_id
         JOIN telegram_account_sessions s ON s.account_id = a.id
         WHERE ca.campaign_id = $1 AND a.deleted_at IS NULL
           AND a.status IN ('active', 'cooldown') AND a.connection_status = 'connected'
         LIMIT 1`,
        [id],
      )
      if (!connectedAccount.rowCount) throw new HttpError(409, 'Reconnect the campaign’s Telegram account before resuming.')
    }
    if (input.status === 'cancelled' && !['scheduled', 'running', 'paused'].includes(current.rows[0].status)) {
      throw new HttpError(409, 'Only a scheduled, running, or paused campaign can be cancelled.')
    }
    await client.query(
      'UPDATE campaigns SET status = $2, updated_at = now() WHERE id = $1',
      [id, input.status],
    )
    if (input.status === 'cancelled' || input.status === 'archived') {
      await client.query(
        `UPDATE campaign_messages SET status = 'cancelled', failure_reason = 'Campaign cancelled before delivery.'
         WHERE campaign_id = $1 AND status = 'pending'`,
        [id],
      )
      await client.query(
        `UPDATE campaign_recipients SET status = 'skipped'
         WHERE campaign_id = $1 AND status = 'queued'`,
        [id],
      )
    }
    await writeActivity(client, req.user!.id, `campaign.${input.status}`, 'campaign', id, `Changed “${current.rows[0].name}” to ${input.status}`)
  })
  res.status(204).end()
})

app.delete('/api/campaigns/:id', requireRoles('admin'), async (req: ApiRequest, res) => {
  const id = uuidSchema.parse(req.params.id)
  await inTransaction(async (client) => {
    const result = await client.query(
      `UPDATE campaigns SET status = 'cancelled', deleted_at = now(), updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL RETURNING name`,
      [id],
    )
    if (!result.rowCount) throw new HttpError(404, 'Campaign not found.')
    await client.query(
      `UPDATE campaign_messages SET status = 'cancelled', failure_reason = 'Campaign deleted before delivery.'
       WHERE campaign_id = $1 AND status = 'pending'`,
      [id],
    )
    await client.query(
      `UPDATE campaign_recipients SET status = 'skipped'
       WHERE campaign_id = $1 AND status = 'queued'`,
      [id],
    )
    await writeActivity(client, req.user!.id, 'campaign.deleted', 'campaign', id, `Deleted campaign plan “${result.rows[0].name}”`)
  })
  res.status(204).end()
})

app.get('/api/activity', async (_req, res) => {
  const { rows } = await pool.query<{ id: string; action: string; entity_type: string; details: string; created_at: string; actor_name: string | null }>(`
    SELECT l.id, l.action, l.entity_type, l.details, l.created_at, u.name AS actor_name
    FROM activity_logs l
    LEFT JOIN users u ON u.id = l.user_id
    ORDER BY l.created_at DESC
    LIMIT 100
  `)
  res.json(rows.map((row) => ({
    id: row.id,
    message: activityMessage(row.details, row.actor_name, row.action),
    createdAt: row.created_at,
    action: row.action,
    entityType: row.entity_type,
  })))
})

app.get('/api/workspace/export', async (req: ApiRequest, res) => {
  const [summary, proxies, recipients, campaigns, activity] = await Promise.all([
    pool.query('SELECT (SELECT count(*) FROM proxies WHERE deleted_at IS NULL) AS proxies, (SELECT count(*) FROM recipients WHERE deleted_at IS NULL) AS recipients, (SELECT count(*) FROM campaigns WHERE deleted_at IS NULL) AS campaigns'),
    pool.query('SELECT id, host, port, protocol, country, city, status, created_at FROM proxies WHERE deleted_at IS NULL ORDER BY created_at DESC'),
    pool.query(`
      SELECT r.id, r.first_name, r.last_name, r.phone_number, r.telegram_username, r.country,
        EXISTS (SELECT 1 FROM eligible_recipients er WHERE er.id = r.id) AS consent, r.created_at
      FROM recipients r WHERE r.deleted_at IS NULL ORDER BY r.created_at DESC
    `),
    pool.query('SELECT id, name, description, status, recipient_limit, schedule_at, created_at FROM campaigns WHERE deleted_at IS NULL ORDER BY created_at DESC'),
    pool.query('SELECT action, entity_type, details, created_at FROM activity_logs ORDER BY created_at DESC LIMIT 100'),
  ])
  await pool.query(
    `INSERT INTO activity_logs (id, user_id, action, entity_type, details)
     VALUES ($1, $2, 'workspace.exported', 'workspace', json_object('message', 'Exported workspace data'))`,
    [randomUUID(), req.user!.id],
  )
  res.json({
    exportedAt: new Date().toISOString(),
    summary: summary.rows[0],
    proxies: proxies.rows,
    recipients: recipients.rows.map((row) => ({ ...row, consent: Boolean(row.consent) })),
    campaigns: campaigns.rows,
    activity: activity.rows,
  })
})

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'API endpoint not found.')))

const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ') })
    return
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (error instanceof TelegramIntegrationError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (typeof error === 'object' && error !== null && 'errcode' in error
    && (error.errcode === 2067 || error.errcode === 1555)) {
    res.status(409).json({ error: 'A record with the same unique identifier already exists.' })
    return
  }
  console.error('Unhandled API error:', error)
  res.status(500).json({ error: 'The request could not be completed.' })
}
app.use(errorHandler)

if (env.NODE_ENV === 'production') {
  const distDirectory = fileURLToPath(new URL('../../dist/', import.meta.url))
  app.use(express.static(distDirectory, { index: false, maxAge: '1h' }))
  app.use((_req, res, next) => {
    res.sendFile(fileURLToPath(new URL('../../dist/index.html', import.meta.url)), (error) => {
      if (error) next(error)
    })
  })
}

export { app }
