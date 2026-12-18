import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { Api, HttpProxyTransport, MTProxyTransport, SocksTransport, TelegramClient } from 'teleproto'
import { SessionPasswordNeededError, PhoneCodeExpiredError, PhoneCodeInvalidError, PhoneNumberBannedError, PhoneNumberFloodError, PhoneNumberInvalidError, FloodWaitError } from 'teleproto/errors'
import { StringSession } from 'teleproto/sessions'
import { env } from './env.js'
import { pool } from './db.js'
import { isMessageAtOrAfterInboxStart } from './inboxCutoff.js'

const SESSION_KEY_VERSION = 'aes-256-gcm-v1'
const LOGIN_TTL_MS = 10 * 60 * 1000
const PROXY_ROUTE_CHECK_TIMEOUT_MS = 90_000
export const TELEGRAM_RECONNECT_REQUIRED = 'Reconnect the selected Telegram account before campaign delivery. No message was sent.'
const pendingLogins = new Map<string, {
  client: TelegramClient
  phoneNumber: string
  phoneCodeHash: string
  passwordRequired: boolean
  expiresAt: number
  expiryTimer: NodeJS.Timeout
}>()
const connectedClients = new Map<string, TelegramClient>()

export class TelegramIntegrationError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
    readonly transient = false,
  ) {
    super(message)
  }
}

function credentials() {
  if (!env.TELEGRAM_API_ID || !env.TELEGRAM_API_HASH || !env.TELEGRAM_SESSION_ENCRYPTION_KEY) {
    throw new TelegramIntegrationError(503, 'Configure TELEGRAM_API_ID, TELEGRAM_API_HASH, and TELEGRAM_SESSION_ENCRYPTION_KEY locally before connecting an account.')
  }
  const encryptionKey = Buffer.from(env.TELEGRAM_SESSION_ENCRYPTION_KEY, 'base64')
  if (encryptionKey.length !== 32) {
    throw new TelegramIntegrationError(503, 'TELEGRAM_SESSION_ENCRYPTION_KEY must be a base64-encoded 32-byte key.')
  }
  return { apiId: env.TELEGRAM_API_ID, apiHash: env.TELEGRAM_API_HASH, encryptionKey }
}

function createClient(session = '') {
  const { apiId, apiHash } = credentials()
  const transport = telegramTransport()
  return new TelegramClient(new StringSession(session), apiId, apiHash, {
    connectionRetries: 2,
    timeout: 15,
    autoReconnect: false,
    ...(transport ? { transport } : {}),
  })
}

function telegramTransportError(error: unknown) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
  const timedOut = error instanceof Error && /timed out after \d+s/i.test(error.message)

  if (error instanceof Error && error.name === 'ProxyRejectedError') {
    return new TelegramIntegrationError(502, 'The proxy rejected Telegram’s CONNECT request. Check that it allows TCP connections to Telegram data centers on port 443 and that its credentials are valid.', undefined, true)
  }
  if (code === 'ECONNRESET') {
    return new TelegramIntegrationError(502, env.TELEGRAM_PROXY_URL
      ? 'The connection through the configured proxy was reset during Telegram’s MTProto handshake (ECONNRESET). Check that the route allows Telegram MTProto over TCP 443. API credentials have not yet been checked.'
      : 'The direct connection to Telegram was reset during the MTProto handshake (ECONNRESET). No TELEGRAM_PROXY_URL is configured, so check this PC’s network route or configure a trusted Telegram-compatible proxy. API credentials have not yet been checked.', undefined, true)
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
    return new TelegramIntegrationError(504, env.TELEGRAM_PROXY_URL
      ? 'Timed out connecting to Telegram through the configured proxy. Check that the provider supports Telegram MTProto over TCP 443.'
      : 'Timed out connecting directly to Telegram. No TELEGRAM_PROXY_URL is configured, so TeleCRM is using this PC’s network route. Connect a VPN on this PC and ensure Node.js traffic is included, or configure a Telegram-compatible proxy. No login code was requested.', undefined, true)
  }
  if (timedOut) {
    return new TelegramIntegrationError(504, env.TELEGRAM_PROXY_URL
      ? 'The Telegram data-center connection timed out through the configured proxy. Check that the provider allows Telegram MTProto over TCP 443.'
      : 'The direct connection to a Telegram data center timed out. No TELEGRAM_PROXY_URL is configured, so TeleCRM is using this PC’s network route. Connect a VPN on this PC and ensure Node.js traffic is included, or configure a Telegram-compatible proxy. No login code was requested.', undefined, true)
  }
  if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return new TelegramIntegrationError(502, env.TELEGRAM_PROXY_URL
      ? `Could not reach Telegram through the configured proxy (${code}). Check the proxy endpoint and its Telegram route support.`
      : `Could not reach Telegram over this PC’s direct network route (${code}). Check the network route or configure a trusted Telegram-compatible proxy.`, undefined, true)
  }
  return undefined
}

export async function checkConfiguredTelegramProxy(target: { host: string; port: number; protocol: string }) {
  if (!env.TELEGRAM_PROXY_URL) {
    throw new TelegramIntegrationError(409, 'Configure TELEGRAM_PROXY_URL on the server before checking a proxy.')
  }

  let url: URL
  try {
    url = new URL(env.TELEGRAM_PROXY_URL)
  } catch {
    throw new TelegramIntegrationError(503, 'TELEGRAM_PROXY_URL is invalid.')
  }

  const protocol = ({
    'socks5:': 'SOCKS5',
    'http:': 'HTTP',
    'https:': 'HTTPS',
  } as Record<string, string>)[url.protocol]
  const configuredHost = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const targetHost = target.host.replace(/^\[|\]$/g, '').toLowerCase()
  if (!protocol || !url.port || protocol !== target.protocol || configuredHost !== targetHost || Number(url.port) !== target.port) {
    throw new TelegramIntegrationError(409, 'This record does not match the host, port, and protocol in TELEGRAM_PROXY_URL.')
  }

  const client = createClient()
  const startedAt = Date.now()
  let timeoutHandle: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => reject(new TelegramIntegrationError(
      504,
      'Telegram route check timed out after 90 seconds. Check that the proxy supports Telegram MTProto over TCP 443.',
    )), PROXY_ROUTE_CHECK_TIMEOUT_MS)
  })
  try {
    await Promise.race([client.connect(), timeout])
    return Date.now() - startedAt
  } catch (error) {
    if (error instanceof TelegramIntegrationError && error.status === 504) throw error
    const transportError = telegramTransportError(error)
    if (transportError) throw transportError
    throw new TelegramIntegrationError(502, 'Could not connect to a Telegram data center through this proxy.')
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    void client.disconnect().catch((error: unknown) => {
      console.error('Could not close the temporary Telegram proxy connection:', error instanceof Error ? error.name : 'Unknown error')
    })
  }
}

function telegramTransport() {
  const configuredUrl = env.TELEGRAM_PROXY_URL
  if (!configuredUrl) return undefined

  let url: URL
  try {
    url = new URL(configuredUrl)
  } catch {
    throw new TelegramIntegrationError(503, 'TELEGRAM_PROXY_URL is invalid. Configure an HTTP, SOCKS5, or MTProxy URL locally.')
  }

  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = Number(url.port)
  const pathIsRoot = url.pathname === '' || url.pathname === '/'
  if (!host || !url.port || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TelegramIntegrationError(503, 'TELEGRAM_PROXY_URL must include a proxy host and port.')
  }

  if (url.protocol === 'socks5:') {
    if (!pathIsRoot || url.search || url.hash) {
      throw new TelegramIntegrationError(503, 'SOCKS5 proxy URLs must not include a path, query, or fragment.')
    }

    const hasUsername = Boolean(url.username)
    const hasPassword = Boolean(url.password)
    if (hasUsername !== hasPassword) {
      throw new TelegramIntegrationError(503, 'SOCKS5 proxy authentication requires both username and password.')
    }

    try {
      return new SocksTransport({
        host,
        port,
        version: 5,
        ...(hasUsername ? {
          username: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
        } : {}),
      })
    } catch {
      throw new TelegramIntegrationError(503, 'SOCKS5 proxy URL contains invalid encoded credentials.')
    }
  }

  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (!pathIsRoot || url.search || url.hash) {
      throw new TelegramIntegrationError(503, 'HTTP proxy URLs must not include a path, query, or fragment.')
    }

    const hasUsername = Boolean(url.username)
    const hasPassword = Boolean(url.password)
    if (hasUsername !== hasPassword) {
      throw new TelegramIntegrationError(503, 'HTTP proxy authentication requires both username and password.')
    }

    try {
      return new HttpProxyTransport({
        host,
        port,
        tls: url.protocol === 'https:',
        ...(hasUsername ? {
          username: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
        } : {}),
      })
    } catch {
      throw new TelegramIntegrationError(503, 'HTTP proxy URL contains invalid encoded credentials.')
    }
  }

  if (url.protocol === 'mtproxy:') {
    const secrets = url.searchParams.getAll('secret')
    if (url.username || url.password || !pathIsRoot || url.hash ||
      secrets.length !== 1 || Array.from(url.searchParams.keys()).some((key) => key !== 'secret')) {
      throw new TelegramIntegrationError(503, 'MTProxy URLs must contain only one secret query parameter.')
    }
    const secret = secrets[0]?.trim().replace(/ /g, '+')
    if (!secret) {
      throw new TelegramIntegrationError(503, 'MTProxy URL is missing its secret query parameter.')
    }
    const transport = new MTProxyTransport({ host, port, secret })
    try {
      transport.resolve()
    } catch {
      throw new TelegramIntegrationError(503, 'MTProxy secret format is invalid. Check the endpoint details supplied by your proxy provider.')
    }
    return transport
  }

  throw new TelegramIntegrationError(503, 'TELEGRAM_PROXY_URL must use http://, https://, socks5://, or mtproxy://.')
}

function encryptSession(session: string) {
  const { encryptionKey } = credentials()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv)
  const ciphertext = Buffer.concat([cipher.update(session, 'utf8'), cipher.final()])
  return { encryptedSession: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]), keyVersion: SESSION_KEY_VERSION }
}

function decryptSession(encryptedSession: Uint8Array, keyVersion: string) {
  const { encryptionKey } = credentials()
  if (keyVersion !== SESSION_KEY_VERSION) {
    throw new TelegramIntegrationError(500, 'This Telegram session uses an unsupported encryption-key version.')
  }
  const payload = Buffer.from(encryptedSession)
  if (payload.length < 29) throw new TelegramIntegrationError(500, 'The saved Telegram session is invalid.')
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey, payload.subarray(0, 12))
  decipher.setAuthTag(payload.subarray(12, 28))
  try {
    return Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    throw new TelegramIntegrationError(500, 'Could not decrypt the saved Telegram session. Check the local encryption key.')
  }
}

function telegramError(error: unknown) {
  if (error instanceof TelegramIntegrationError) return error
  if (error instanceof PhoneCodeInvalidError) return new TelegramIntegrationError(400, 'The Telegram login code is incorrect.')
  if (error instanceof PhoneCodeExpiredError) return new TelegramIntegrationError(400, 'The Telegram login code expired. Request a new code.')
  if (error instanceof PhoneNumberInvalidError) return new TelegramIntegrationError(400, 'Telegram rejected this phone number. Check its international format.')
  if (error instanceof PhoneNumberBannedError) return new TelegramIntegrationError(403, 'Telegram does not allow this phone number to sign in.')
  if (error instanceof PhoneNumberFloodError) return new TelegramIntegrationError(429, 'Telegram is temporarily limiting login attempts for this phone number.')
  if (error instanceof FloodWaitError) {
    return new TelegramIntegrationError(429, `Telegram asked this account to wait ${error.seconds} seconds before trying again.`, error.seconds, true)
  }
  if (error instanceof Error && /PHONE_NUMBER_UNOCCUPIED|AUTH_SIGN_UP_REQUIRED/i.test(error.message)) {
    return new TelegramIntegrationError(400, 'This phone number is not registered with Telegram. Account sign-up is not supported here.')
  }
  if (error instanceof Error && 'errorMessage' in error && typeof error.errorMessage === 'string') {
    const code = error.errorMessage
    if (/^(API_ID_INVALID|API_HASH_INVALID|CONNECTION_API_ID_INVALID)$/.test(code)) {
      return new TelegramIntegrationError(503, 'Telegram rejected the configured API ID/hash. Verify that both values belong to the same app at my.telegram.org, and replace any credentials that were exposed.')
    }
    if (code === 'API_ID_PUBLISHED_FLOOD') {
      return new TelegramIntegrationError(429, 'Telegram is limiting this published API ID. Replace the exposed API credentials and try again later.')
    }
    if (/^[A-Z][A-Z0-9_]{0,79}$/.test(code)) {
      return new TelegramIntegrationError(502, `Telegram rejected the login request (${code}).`)
    }
  }
  const transportError = telegramTransportError(error)
  if (transportError) return transportError
  return new TelegramIntegrationError(502, 'Telegram could not complete the login request. Check the phone number and Telegram API configuration.')
}

async function clearPending(accountId: string) {
  const pending = pendingLogins.get(accountId)
  if (!pending) return
  clearTimeout(pending.expiryTimer)
  pendingLogins.delete(accountId)
  await pending.client.disconnect().catch((error: unknown) => console.error('Could not close expired Telegram login connection:', error))
}

export async function connectSavedTelegramAccount(accountId: string) {
  credentials()
  const connected = connectedClients.get(accountId)
  if (connected) {
    if (connected.connected) {
      const user = await connected.getMe().catch((error: unknown) => { throw telegramError(error) })
      return { telegramUserId: user.id.toString(), username: user.username ?? '' }
    }
    connectedClients.delete(accountId)
    await connected.disconnect().catch((error: unknown) => console.error('Could not close stale Telegram connection:', error))
  }
  const stored = await pool.query<{ encrypted_session: Uint8Array; encryption_key_version: string }>(
    'SELECT encrypted_session, encryption_key_version FROM telegram_account_sessions WHERE account_id = $1',
    [accountId],
  )
  if (!stored.rows[0]) return null
  const session = decryptSession(stored.rows[0].encrypted_session, stored.rows[0].encryption_key_version)
  const client = createClient(session)
  try {
    await client.connect()
    const user = await client.getMe()
    connectedClients.set(accountId, client)
    return { telegramUserId: user.id.toString(), username: user.username ?? '' }
  } catch (error) {
    await client.disconnect().catch((disconnectError: unknown) => console.error('Could not close Telegram connection:', disconnectError))
    throw telegramError(error)
  }
}

export async function restorePreviouslyConnectedTelegramAccounts() {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT a.id FROM telegram_accounts a
     JOIN telegram_account_sessions s ON s.account_id = a.id
     WHERE a.deleted_at IS NULL AND a.status = 'active' AND a.connection_status IN ('connected', 'error')
     ORDER BY a.created_at`,
  )
  for (const { id } of rows) {
    try {
      const restored = await connectSavedTelegramAccount(id)
      if (!restored) throw new Error('No saved Telegram session was available.')
      await pool.query(
        `UPDATE telegram_accounts SET telegram_user_id = $2, username = $3, status = 'active',
           connection_status = 'connected', last_activity_at = now(),
           inbox_sync_started_at = COALESCE(inbox_sync_started_at, now()), updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL`,
        [id, restored.telegramUserId, restored.username || null],
      )
    } catch (error) {
      if (error instanceof TelegramIntegrationError && error.transient) {
        console.warn(`Could not restore Telegram account ${id} due to a temporary connection issue; retaining its saved session:`, error.message)
        await pool.query(
          `UPDATE telegram_accounts SET status = 'active', connection_status = 'error', updated_at = now()
           WHERE id = $1 AND deleted_at IS NULL`,
          [id],
        )
      } else {
        console.error(`Could not restore saved Telegram session for account ${id}:`, error)
        await pool.query(
          `UPDATE telegram_accounts SET status = 'inactive', connection_status = 'disconnected', updated_at = now()
           WHERE id = $1 AND deleted_at IS NULL`,
          [id],
        )
      }
      await pool.query(
        `UPDATE campaigns SET status = 'paused', updated_at = now()
         WHERE status IN ('scheduled', 'running')
           AND id IN (SELECT campaign_id FROM campaign_accounts WHERE account_id = $1)`,
        [id],
      )
    }
  }
}

async function inboxClient(accountId: string) {
  let client = connectedClients.get(accountId)
  if (client) return client
  const restored = await connectSavedTelegramAccount(accountId)
  client = connectedClients.get(accountId)
  if (!restored || !client) {
    throw new TelegramIntegrationError(409, 'Connect this Telegram account before using the inbox.')
  }
  return client
}

function messageTimestamp(value: unknown) {
  if (typeof value === 'number') return new Date(value * 1000).toISOString()
  const timestamp = new Date(String(value ?? '')).getTime()
  return Number.isNaN(timestamp) ? new Date().toISOString() : new Date(timestamp).toISOString()
}

export async function listTelegramInboxDialogs(accountId: string, inboxStartedAt: string) {
  const client = await inboxClient(accountId)
  try {
    const dialogs = await client.getDialogs({ limit: 100 })
    return dialogs.filter((dialog) => dialog.isUser && dialog.id && dialog.message?.date
      && isMessageAtOrAfterInboxStart(messageTimestamp(dialog.message.date), inboxStartedAt)).map((dialog) => ({
      peerId: dialog.id!.toString(),
      title: dialog.name || dialog.title || 'Telegram user',
      username: dialog.entity && 'username' in dialog.entity && typeof dialog.entity.username === 'string'
        ? dialog.entity.username
        : '',
      unreadCount: dialog.unreadCount,
      lastMessage: dialog.message?.text ?? '',
      lastMessageId: dialog.message ? String(dialog.message.id) : '',
      lastMessageDirection: dialog.message?.out ? 'outgoing' as const : 'incoming' as const,
      lastMessageAt: dialog.message?.date ? messageTimestamp(dialog.message.date) : '',
    }))
  } catch (error) {
    throw telegramError(error)
  }
}

async function findTelegramInboxDialog(accountId: string, peerId: string) {
  const client = await inboxClient(accountId)
  try {
    const dialogs = await client.getDialogs({ limit: 100 })
    const dialog = dialogs.find((item) => item.isUser && item.id?.toString() === peerId)
    if (!dialog) throw new TelegramIntegrationError(404, 'Telegram conversation was not found on this account.')
    return { client, dialog }
  } catch (error) {
    throw telegramError(error)
  }
}

export async function getTelegramInboxMessages(accountId: string, peerId: string, inboxStartedAt: string) {
  const { client, dialog } = await findTelegramInboxDialog(accountId, peerId)
  if (!dialog.entity) throw new TelegramIntegrationError(404, 'Telegram conversation has no accessible user entity.')
  try {
    const messages = await client.getMessages(dialog.entity, { limit: 50 })
    return messages.filter((message) => isMessageAtOrAfterInboxStart(
      messageTimestamp(message.date),
      inboxStartedAt,
    )).map((message) => ({
      id: String(message.id),
      body: message.text ?? '',
      direction: message.out ? 'outgoing' as const : 'incoming' as const,
      sentAt: messageTimestamp(message.date),
    }))
  } catch (error) {
    throw telegramError(error)
  }
}

export async function markTelegramInboxRead(accountId: string, peerId: string) {
  const { dialog } = await findTelegramInboxDialog(accountId, peerId)
  try {
    await dialog.markAsRead()
  } catch (error) {
    throw telegramError(error)
  }
}

export async function sendTelegramInboxMessage(accountId: string, peerId: string, body: string) {
  const { dialog } = await findTelegramInboxDialog(accountId, peerId)
  if (!dialog.entity) throw new TelegramIntegrationError(404, 'Telegram conversation has no accessible user entity.')
  try {
    const message = await dialog._client.sendMessage(dialog.entity, { message: body })
    return {
      id: String(message.id),
      body: message.text ?? body,
      sentAt: messageTimestamp(message.date),
    }
  } catch (error) {
    throw telegramError(error)
  }
}

export async function sendTelegramCampaignMessage(
  accountId: string,
  recipient: { id: string; phoneNumber: string; name: string },
  body: string,
) {
  let client = connectedClients.get(accountId)
  if (!client?.connected) {
    let restored: Awaited<ReturnType<typeof connectSavedTelegramAccount>>
    try {
      restored = await connectSavedTelegramAccount(accountId)
    } catch (error) {
      console.error(`Could not restore Telegram account ${accountId} before campaign delivery:`, error)
      throw new TelegramIntegrationError(409, TELEGRAM_RECONNECT_REQUIRED)
    }
    client = connectedClients.get(accountId)
    if (!restored || !client?.connected) {
      throw new TelegramIntegrationError(409, TELEGRAM_RECONNECT_REQUIRED)
    }
  }
  if (!client?.connected) {
    throw new TelegramIntegrationError(409, TELEGRAM_RECONNECT_REQUIRED)
  }
  try {
    const clientId = Date.now()
    const imported = await client.importContacts([{
      clientId,
      phone: recipient.phoneNumber,
      firstName: recipient.name,
    }])
    const importedContact = imported.imported.find((contact) => contact.clientId.toString() === String(clientId))
    const user = importedContact
      ? imported.users.find((candidate) => candidate.id.toString() === importedContact.userId.toString())
      : undefined
    if (!(user instanceof Api.User)) {
      throw new TelegramIntegrationError(422, 'Telegram could not resolve this phone number to a reachable account. No message was sent.')
    }

    const duplicate = await pool.query<{ id: string }>(
      `SELECT id FROM recipients
       WHERE telegram_user_id = $1 AND id != $2 AND deleted_at IS NULL
       LIMIT 1`,
      [user.id.toString(), recipient.id],
    )
    if (duplicate.rows[0]) {
      throw new TelegramIntegrationError(409, 'This Telegram account is already linked to another recipient record. No message was sent.')
    }
    await pool.query(
      `UPDATE recipients SET telegram_user_id = $2, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL`,
      [recipient.id, user.id.toString()],
    )

    const message = await client.sendMessage(user, { message: body })
    return {
      telegramMessageId: String(message.id),
      telegramUserId: user.id.toString(),
      sentAt: messageTimestamp(message.date),
    }
  } catch (error) {
    throw telegramError(error)
  }
}

export async function beginTelegramLogin(accountId: string, phoneNumber: string) {
  const config = credentials()
  if (pendingLogins.has(accountId)) {
    throw new TelegramIntegrationError(409, 'A Telegram login code is already pending for this account.')
  }
  const client = createClient()
  try {
    await client.connect()
    const sentCode = await client.sendCode(
      { apiId: config.apiId, apiHash: config.apiHash },
      phoneNumber,
    )
    const expiryTimer = setTimeout(() => {
      void clearPending(accountId)
      void pool.query(
        `UPDATE telegram_accounts SET status = 'authentication_required', updated_at = now()
         WHERE id = $1 AND deleted_at IS NULL AND status = 'connecting'`,
        [accountId],
      ).catch((error: unknown) => console.error('Could not update expired Telegram login state:', error))
    }, LOGIN_TTL_MS)
    expiryTimer.unref()
    pendingLogins.set(accountId, {
      client,
      phoneNumber,
      phoneCodeHash: sentCode.phoneCodeHash,
      passwordRequired: false,
      expiresAt: Date.now() + LOGIN_TTL_MS,
      expiryTimer,
    })
    return { deliveryMethod: sentCode.isCodeViaApp ? 'Telegram app' : 'SMS or another Telegram method' }
  } catch (error) {
    await client.disconnect().catch((disconnectError: unknown) => console.error('Could not close failed Telegram login connection:', disconnectError))
    throw telegramError(error)
  }
}

export async function verifyTelegramLogin(accountId: string, code: string | undefined, password: string | undefined) {
  const config = credentials()
  const pending = pendingLogins.get(accountId)
  if (!pending || pending.expiresAt <= Date.now()) {
    await clearPending(accountId)
    throw new TelegramIntegrationError(409, 'The Telegram login has expired. Start the connection again.')
  }
  try {
    if (pending.passwordRequired) {
      if (!password) return { requiresPassword: true as const }
      await pending.client.signInWithPassword(
        { apiId: config.apiId, apiHash: config.apiHash },
        { password: async () => password, onError: async () => true },
      )
    } else {
      if (!code) throw new TelegramIntegrationError(400, 'Enter the Telegram login code.')
      try {
        await pending.client.invoke(new Api.auth.SignIn({
          phoneNumber: pending.phoneNumber,
          phoneCodeHash: pending.phoneCodeHash,
          phoneCode: code,
        }))
      } catch (error) {
        if (!(error instanceof SessionPasswordNeededError)) throw error
        pending.passwordRequired = true
        if (!password) return { requiresPassword: true as const }
        await pending.client.signInWithPassword(
          { apiId: config.apiId, apiHash: config.apiHash },
          { password: async () => password, onError: async () => true },
        )
      }
    }

    const user = await pending.client.getMe()
    const session = pending.client.session.save()
    if (!session) throw new TelegramIntegrationError(500, 'Telegram did not provide a session to save.')
    const encrypted = encryptSession(session)
    return {
      requiresPassword: false as const,
      telegramUserId: user.id.toString(),
      username: user.username ?? '',
      encryptedSession: encrypted.encryptedSession,
      keyVersion: encrypted.keyVersion,
    }
  } catch (error) {
    throw telegramError(error)
  }
}

export function activateTelegramSession(accountId: string) {
  const pending = pendingLogins.get(accountId)
  if (!pending) throw new TelegramIntegrationError(409, 'The Telegram login expired before it could be saved.')
  clearTimeout(pending.expiryTimer)
  pendingLogins.delete(accountId)
  connectedClients.set(accountId, pending.client)
}

export async function cancelTelegramLogin(accountId: string) {
  await clearPending(accountId)
}

export async function disconnectTelegramAccount(accountId: string) {
  await clearPending(accountId)
  const client = connectedClients.get(accountId)
  if (!client) return
  connectedClients.delete(accountId)
  await client.disconnect().catch(() => {
    throw new TelegramIntegrationError(502, 'Could not close the Telegram connection cleanly.')
  })
}
