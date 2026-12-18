import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Activity, AlertTriangle, ArrowDownToLine, Bot, Check, Clipboard, FileText,
  Inbox, Link2, LockKeyhole, MessageSquareText, Plus, RefreshCw, ShieldCheck,
  Trash2, Users, X,
} from 'lucide-react'
import { apiRequest, jsonBody } from './api'

export type OperationalScreenName =
  | 'Warmup & Account Health'
  | 'Phone Checker'
  | 'Inbox'
  | 'Agent Links'
  | 'Message Templates'
  | 'Users & Roles'

const TODAY_TIMESTAMP = Date.now()
const TODAY = new Date(TODAY_TIMESTAMP).toISOString().slice(0, 10)

type TelegramAccount = {
  id: string
  accountName: string
  phoneNumber: string
  status: string
  connectionStatus: string
  messagesSentToday: number
  dailyMessageLimit: number
  totalMessagesSent: number
  lastActivityAt: string
}

type WarmupPlan = {
  id: string
  startsOn: string
  initialDailyLimit: number
  targetDailyLimit: number
  dailyIncrement: number
  status: 'planned' | 'active' | 'paused'
}

type WarmupAccount = TelegramAccount & { plan: WarmupPlan | null }
type PhoneCheckItem = { input: string; normalized: string; valid: boolean; duplicate: boolean; reason: string }
type Conversation = {
  id: string
  peerId: string
  unreadCount: number
  lastMessageAt: string
  lastMessage: string
  accountId: string
  accountName: string
  username: string
  title: string
}
type InboxConversationsPage = { items: Conversation[]; total: number }
type ConversationMessage = { id: string; direction: 'incoming' | 'outgoing'; body: string; sentAt: string }
type AgentUser = { id: string; name: string; email: string }
type AgentLink = {
  id: string
  code: string
  title: string
  viewCount: number
  leadCount: number
  createdAt: string
  agent: AgentUser
}
type Template = { id: string; name: string; category: string; body: string; createdAt: string; updatedAt: string }
type WorkspaceUser = {
  id: string
  email: string
  name: string
  status: 'active' | 'disabled' | 'locked'
  createdAt: string
  lastLoginAt: string
  roles: { id: string; name: string }[]
}
type Role = { id: string; name: string; description: string }

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'The request could not be completed.'
}

function formatDate(value: string) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date)
}

function formatDateTime(value: string) {
  if (!value) return 'No activity recorded'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function sortInboxConversations(conversations: Conversation[]) {
  return [...conversations].sort((left, right) => {
    const unreadPriority = Number(right.unreadCount > 0) - Number(left.unreadCount > 0)
    if (unreadPriority) return unreadPriority
    return (new Date(right.lastMessageAt).getTime() || 0) - (new Date(left.lastMessageAt).getTime() || 0)
  })
}

function csvCell(value: string) {
  return `"${value.replace(/"/g, '""')}"`
}

function downloadCsv(filename: string, rows: string[][]) {
  const content = rows.map((row) => row.map(csvCell).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  URL.revokeObjectURL(url)
}

function PageTitle({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{action}</div>
}

function ErrorNotice({ error }: { error: string }) {
  return error ? <div className="notice error-notice"><AlertTriangle size={16} /><span>{error}</span></div> : null
}

export function OperationalScreen({ screen, accounts }: { screen: OperationalScreenName; accounts: TelegramAccount[] }) {
  switch (screen) {
    case 'Warmup & Account Health': return <WarmupPage />
    case 'Phone Checker': return <PhoneCheckerPage />
    case 'Inbox': return <InboxPage accounts={accounts} />
    case 'Agent Links': return <AgentLinksPage />
    case 'Message Templates': return <TemplatesPage />
    case 'Users & Roles': return <UsersRolesPage />
  }
}

export function PublicLeadForm({ code }: { code: string }) {
  const [link, setLink] = useState<{ title: string; agentName: string } | null>(null)
  const [error, setError] = useState('')
  const [complete, setComplete] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    apiRequest<{ title: string; agentName: string }>(`/api/public/agent-links/${encodeURIComponent(code)}`)
      .then(setLink)
      .catch((cause: unknown) => setError(errorText(cause)))
  }, [code])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setSaving(true)
    const form = new FormData(event.currentTarget)
    try {
      await apiRequest(`/api/public/agent-links/${encodeURIComponent(code)}/leads`, {
        method: 'POST',
        body: jsonBody({
          name: String(form.get('name') ?? '').trim(),
          phoneNumber: String(form.get('phoneNumber') ?? '').trim(),
          consent: form.get('consent') === 'on',
        }),
      })
      setComplete(true)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  return <main className="public-lead-shell">
    <section className="panel public-lead-card">
      <div className="brand-mark"><Bot size={18} /></div>
      {error && !link ? <><h1>Link unavailable</h1><p>{error}</p></> : !link ? <><h1>Loading referral form…</h1><p>Please wait.</p></> : complete
        ? <><h1>Thanks, {link.agentName} received your details.</h1><p>Your information was added to the workspace. Marketing consent was recorded only if you selected it.</p></>
        : <><div className="eyebrow">REFERRAL FROM {link.agentName.toUpperCase()}</div><h1>{link.title}</h1><p>Share your name and phone number so the team can follow up.</p>
          <form onSubmit={(event) => void submit(event)} className="form-grid">
            <label className="field full">Name<input name="name" required maxLength={120} autoComplete="name" /></label>
            <label className="field full">Phone number<input name="phoneNumber" type="tel" required maxLength={20} placeholder="+15551234567" autoComplete="tel" /><small>Use international format.</small></label>
            <label className="public-consent"><input name="consent" type="checkbox" /><span>I agree to receive relevant messages on Telegram. This is optional and can be withdrawn later.</span></label>
            {error && <div className="form-error full"><AlertTriangle size={15} />{error}</div>}
            <button type="submit" className="button button-primary full" disabled={saving}>{saving ? 'Submitting…' : 'Send my details'}</button>
          </form>
        </>}
    </section>
  </main>
}

function WarmupPage() {
  const [rows, setRows] = useState<WarmupAccount[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const load = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true)
    try {
      setRows(await apiRequest<WarmupAccount[]>('/api/warmup'))
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => {
    let active = true
    apiRequest<WarmupAccount[]>('/api/warmup')
      .then((data) => { if (active) setRows(data) })
      .catch((cause: unknown) => { if (active) setError(errorText(cause)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [])

  async function createPlan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const formElement = event.currentTarget
    const form = new FormData(formElement)
    const body = {
      accountId: String(form.get('accountId') ?? ''),
      startsOn: String(form.get('startsOn') ?? ''),
      initialDailyLimit: Number(form.get('initialDailyLimit')),
      targetDailyLimit: Number(form.get('targetDailyLimit')),
      dailyIncrement: Number(form.get('dailyIncrement')),
    }
    setSaving(true)
    try {
      await apiRequest('/api/warmup/plans', { method: 'POST', body: jsonBody(body) })
      formElement.reset()
      setNotice('Warm-up plan saved. No messages will be sent automatically.')
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  async function changePlan(plan: WarmupPlan, status: 'active' | 'paused' | 'completed') {
    setError('')
    try {
      await apiRequest(`/api/warmup/plans/${plan.id}`, { method: 'PATCH', body: jsonBody({ status }) })
      setNotice(`Plan marked ${status}.`)
      await load()
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  const availableAccounts = rows.filter((account) => !account.plan)
  return <>
    <PageTitle eyebrow="ACCOUNT OPERATIONS" title="Warmup & Account Health" description="Review connection health and keep an advisory, gradual warm-up plan for each account." />
    <div className="notice"><ShieldCheck size={16} /><span>Planner only: it does not send messages or change Telegram limits. Health is based on actual connection and account status, not simulated scores.</span></div>
    <ErrorNotice error={error} />
    {notice && <div className="success-notice"><Check size={15} />{notice}<button className="icon-button" aria-label="Dismiss" onClick={() => setNotice('')}><X size={14} /></button></div>}
    <div className="module-stats">
      <div><span>Accounts</span><strong>{rows.length}</strong></div>
      <div><span>Connected</span><strong className="green-text">{rows.filter((row) => row.connectionStatus === 'connected').length}</strong></div>
      <div><span>Needs attention</span><strong className="red-text">{rows.filter((row) => ['banned', 'restricted', 'flooded', 'cooldown'].includes(row.status)).length}</strong></div>
      <div><span>Open plans</span><strong className="blue-text">{rows.filter((row) => row.plan).length}</strong></div>
    </div>
    <div className="content-grid module-grid">
      <section className="panel module-card">
        <div className="panel-heading"><div><h2>Create a warm-up plan</h2><p>Manual guidance only; not an automated sender.</p></div><Activity size={18} className="panel-heading-icon" /></div>
        <form className="module-form" onSubmit={(event) => void createPlan(event)}>
          <label className="field full">Telegram account<select name="accountId" required defaultValue=""><option value="" disabled>Select account</option>{availableAccounts.map((account) => <option key={account.id} value={account.id}>{account.accountName} · {account.phoneNumber || 'No phone'}</option>)}</select></label>
          <label className="field">Start date<input name="startsOn" type="date" required defaultValue={TODAY} /></label>
          <label className="field">Initial daily limit<input name="initialDailyLimit" type="number" min="1" max="100" required defaultValue="5" /></label>
          <label className="field">Target daily limit<input name="targetDailyLimit" type="number" min="1" max="1000" required defaultValue="25" /></label>
          <label className="field">Increase per day<input name="dailyIncrement" type="number" min="1" max="100" required defaultValue="2" /></label>
          <button className="button button-primary full" type="submit" disabled={saving || !availableAccounts.length}><Plus size={15} />{saving ? 'Saving…' : 'Save plan'}</button>
          {!availableAccounts.length && <small className="full muted">All accounts already have an open plan, or no account records exist.</small>}
        </form>
      </section>
      <section className="panel module-card">
        <div className="panel-heading"><div><h2>Account health</h2><p>Current connection and message counters.</p></div><button className="icon-button" aria-label="Refresh health" onClick={() => void load()}><RefreshCw size={15} /></button></div>
        {loading ? <p className="module-empty">Loading account health…</p> : rows.length ? <div className="account-health-list">{rows.map((row) => {
          const limited = ['banned', 'restricted', 'flooded', 'cooldown'].includes(row.status)
          const state = limited ? `Attention · ${row.status.replace(/_/g, ' ')}` : row.connectionStatus === 'connected' ? 'Connected' : `Not connected · ${row.status.replace(/_/g, ' ')}`
          const plan = row.plan
          const days = plan ? Math.max(0, Math.floor((TODAY_TIMESTAMP - new Date(`${plan.startsOn}T00:00:00`).getTime()) / 86400000)) : 0
          const dailyTarget = plan ? Math.min(plan.targetDailyLimit, plan.initialDailyLimit + days * plan.dailyIncrement) : 0
          return <article className="account-health-row" key={row.id}>
            <div className="account-health-heading"><div><strong>{row.accountName}</strong><span>{row.phoneNumber || 'No phone number'}</span></div><span className={`health-state ${limited ? 'warning' : row.connectionStatus === 'connected' ? 'good' : ''}`}>{state}</span></div>
            <div className="health-metrics"><span>Sent today <b>{row.messagesSentToday}</b></span><span>Existing daily limit <b>{row.dailyMessageLimit || '—'}</b></span><span>Last activity <b>{formatDateTime(row.lastActivityAt)}</b></span></div>
            {plan ? <div className="plan-summary"><div><strong>Plan · {plan.status}</strong><span>Started {formatDate(plan.startsOn)} · advisory target {dailyTarget}/{plan.targetDailyLimit} daily</span></div><div className="row-actions">{plan.status === 'planned' && <button className="small-action subtle" onClick={() => void changePlan(plan, 'active')}>Start</button>}{plan.status === 'active' && <button className="small-action subtle" onClick={() => void changePlan(plan, 'paused')}>Pause</button>}{plan.status === 'paused' && <button className="small-action subtle" onClick={() => void changePlan(plan, 'active')}>Resume</button>}<button className="small-action subtle" onClick={() => void changePlan(plan, 'completed')}>Complete</button></div></div> : <p className="muted module-inline-empty">No warm-up plan.</p>}
          </article>
        })}</div> : <div className="module-empty">Add a Telegram account to see its real connection health here.</div>}
      </section>
    </div>
  </>
}

function PhoneCheckerPage() {
  const [input, setInput] = useState('')
  const [items, setItems] = useState<PhoneCheckItem[]>([])
  const [summary, setSummary] = useState<{ checked: number; valid: number; duplicates: number; invalid: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const phoneNumbers = input.split(/\r?\n/).map((value) => value.trim()).filter(Boolean)
    if (!phoneNumbers.length) { setError('Enter at least one phone number.'); return }
    if (phoneNumbers.length > 1000) { setError('Check up to 1,000 numbers at a time.'); return }
    setBusy(true)
    try {
      const result = await apiRequest<{ checked: number; valid: number; duplicates: number; invalid: number; items: PhoneCheckItem[] }>(
        '/api/phone-checker/check', { method: 'POST', body: jsonBody({ phoneNumbers }) },
      )
      setItems(result.items)
      setSummary({ checked: result.checked, valid: result.valid, duplicates: result.duplicates, invalid: result.invalid })
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <PageTitle eyebrow="CONTACT TOOLS" title="Phone Checker" description="Validate international number formatting and check duplicates against this workspace." />
    <div className="notice"><LockKeyhole size={16} /><span>This checks E.164 format and local duplicates only. It does not query Telegram or confirm that a number belongs to an account.</span></div>
    <ErrorNotice error={error} />
    <section className="panel module-card phone-checker-card">
      <form className="phone-check-form" onSubmit={(event) => void check(event)}>
        <label className="field full">Numbers, one per line<textarea rows={8} value={input} onChange={(event) => setInput(event.target.value)} placeholder={'+15551234567\n+442071838750'} /></label>
        <div className="toolbar-actions"><button type="submit" className="button button-primary" disabled={busy}>{busy ? 'Checking…' : 'Check numbers'}</button>{items.length > 0 && <button type="button" className="button button-secondary" onClick={() => downloadCsv('telecrm-phone-check.csv', [['input', 'normalized', 'valid_format', 'duplicate', 'result'], ...items.map((item) => [item.input, item.normalized, String(item.valid), String(item.duplicate), item.reason])])}><ArrowDownToLine size={15} /> Export results</button>}</div>
      </form>
    </section>
    {summary && <div className="module-stats"><div><span>Checked</span><strong>{summary.checked}</strong></div><div><span>Valid format</span><strong className="green-text">{summary.valid}</strong></div><div><span>Duplicates</span><strong className="blue-text">{summary.duplicates}</strong></div><div><span>Invalid format</span><strong className="red-text">{summary.invalid}</strong></div></div>}
    {items.length > 0 && <section className="panel table-panel"><div className="table-scroll"><table><thead><tr><th>INPUT</th><th>NORMALIZED</th><th>FORMAT</th><th>DUPLICATE</th><th>RESULT</th></tr></thead><tbody>{items.map((item, index) => <tr key={`${item.input}-${index}`}><td>{item.input}</td><td>{item.normalized || '—'}</td><td><span className={`status-pill status-${item.valid ? 'active' : 'error'}`}><i />{item.valid ? 'Valid' : 'Invalid'}</span></td><td>{item.duplicate ? 'Yes' : 'No'}</td><td>{item.reason}</td></tr>)}</tbody></table></div></section>}
  </>
}

function InboxPage({ accounts }: { accounts: TelegramAccount[] }) {
  const connectedAccounts = accounts.filter((account) => account.connectionStatus === 'connected')
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [totalConversations, setTotalConversations] = useState(0)
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null)
  const [messages, setMessages] = useState<ConversationMessage[]>([])
  const [reply, setReply] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [sending, setSending] = useState(false)
  const [syncProgress, setSyncProgress] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const messageHistoryRef = useRef<HTMLDivElement>(null)

  const loadConversations = useCallback(async (offset = 0, append = false) => {
    try {
      const page = await apiRequest<InboxConversationsPage>(
        `/api/inbox/conversations?limit=200&offset=${offset}`,
      )
      setConversations((current) => sortInboxConversations(append
        ? [...current, ...page.items.filter((item) => !current.some((existing) => existing.id === item.id))]
        : page.items))
      setTotalConversations(page.total)
      setActiveConversation((current) => current
        ? page.items.find((conversation) => conversation.id === current.id) ?? current
        : null)
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    }
  }, [])

  const loadMessages = useCallback(async (id: string) => {
    setLoading(true)
    try {
      setMessages(await apiRequest<ConversationMessage[]>(`/api/inbox/conversations/${id}/messages`))
      setConversations((current) => sortInboxConversations(current.map((conversation) =>
        conversation.id === id ? { ...conversation, unreadCount: 0 } : conversation,
      )))
      setActiveConversation((current) => current?.id === id ? { ...current, unreadCount: 0 } : current)
      setError('')
      await loadConversations()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoading(false)
    }
  }, [loadConversations])

  useEffect(() => {
    let active = true
    apiRequest<InboxConversationsPage>('/api/inbox/conversations?limit=200&offset=0')
      .then((page) => {
        if (!active) return
        setConversations(sortInboxConversations(page.items))
        setTotalConversations(page.total)
      })
      .catch((cause: unknown) => { if (active) setError(errorText(cause)) })
    return () => { active = false }
  }, [])
  const visibleConversations = useMemo(() => sortInboxConversations(conversations), [conversations])

  useEffect(() => {
    const history = messageHistoryRef.current
    if (history) history.scrollTop = history.scrollHeight
  }, [activeConversation?.id, messages])

  async function loadMoreConversations() {
    setLoadingMore(true)
    await loadConversations(conversations.length, true)
    setLoadingMore(false)
  }

  async function sync() {
    if (!connectedAccounts.length) return
    setSyncing(true)
    setError('')
    setNotice('')
    let syncedConversations = 0
    let syncedAccounts = 0
    let failedAccounts = 0
    const syncFailures: string[] = []
    try {
      for (const [index, account] of connectedAccounts.entries()) {
        setSyncProgress(`Syncing ${index + 1} of ${connectedAccounts.length}: ${account.accountName}`)
        try {
          const result = await apiRequest<{ synced: number }>('/api/inbox/sync', {
            method: 'POST',
            body: jsonBody({ accountId: account.id }),
          })
          syncedConversations += result.synced
          syncedAccounts += 1
        } catch (cause) {
          failedAccounts += 1
          syncFailures.push(`${account.accountName}: ${errorText(cause)}`)
        }
      }
      await loadConversations()
      setNotice(`Synced ${syncedConversations} private conversations from ${syncedAccounts} account${syncedAccounts === 1 ? '' : 's'}${failedAccounts ? `; ${failedAccounts} account${failedAccounts === 1 ? '' : 's'} could not be synced` : ''}.`)
      if (syncFailures.length) setError(syncFailures.slice(0, 3).join(' · '))
    } finally {
      setSyncing(false)
      setSyncProgress('')
    }
  }

  async function sendReply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeConversation || !reply.trim()) return
    setSending(true)
    setError('')
    try {
      await apiRequest(`/api/inbox/conversations/${activeConversation.id}/reply`, {
        method: 'POST', body: jsonBody({ body: reply.trim() }),
      })
      setReply('')
      await loadMessages(activeConversation.id)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSending(false)
    }
  }

  return <>
    <PageTitle eyebrow="TELEGRAM MESSAGES" title="Inbox" description="View new conversations from all accounts in one list. Only messages from each account’s first connection onward are imported; earlier history is not shown." action={<button className="button button-secondary" onClick={() => void loadConversations()}><RefreshCw size={15} /> Refresh</button>} />
    <div className="notice"><LockKeyhole size={16} /><span>Messages are fetched only when you sync/open a conversation. Replies are sent only when you press Send. No bulk or automated messaging is performed here.</span></div>
    <ErrorNotice error={error} />
    {notice && <div className="success-notice"><Check size={15} />{notice}<button className="icon-button" aria-label="Dismiss" onClick={() => setNotice('')}><X size={14} /></button></div>}
    {!connectedAccounts.length && <div className="notice"><Bot size={16} /><span>No connected Telegram accounts. Threads synced since connection remain visible; connect an account to sync new messages or reply.</span></div>}
    <section className="panel inbox-panel">
      <div className="inbox-toolbar"><span>{connectedAccounts.length} connected account{connectedAccounts.length === 1 ? '' : 's'} · showing {visibleConversations.length} of {totalConversations} conversations</span><button className="button button-primary" onClick={() => void sync()} disabled={!connectedAccounts.length || syncing}><RefreshCw size={15} />{syncing ? syncProgress || 'Syncing…' : 'Sync all connected'}</button></div>
      <div className="inbox-layout">
        <div className="conversation-list">{visibleConversations.map((conversation) => <button key={conversation.id} className={`conversation-item ${activeConversation?.id === conversation.id ? 'active' : ''}`} onClick={() => { setMessages([]); setActiveConversation(conversation); void loadMessages(conversation.id) }}><span className="conversation-avatar"><Bot size={15} /></span><span className="conversation-copy"><strong>{conversation.username ? `@${conversation.username}` : conversation.title || `Telegram user ${conversation.peerId}`}</strong><span>{conversation.lastMessage || 'Open conversation'}</span><small>{conversation.accountName} · {formatDateTime(conversation.lastMessageAt)}</small></span>{conversation.unreadCount > 0 && <span className="conversation-unread">{conversation.unreadCount}</span>}</button>)}
          {!visibleConversations.length && <div className="module-empty">No synced conversations yet. Connect accounts and choose Sync all connected.</div>}
          {visibleConversations.length < totalConversations && <button className="button button-secondary" onClick={() => void loadMoreConversations()} disabled={loadingMore}>{loadingMore ? 'Loading…' : `Load more conversations (${totalConversations - visibleConversations.length} remaining)`}</button>}
        </div>
        <div className="conversation-detail">
          {!activeConversation ? <div className="module-empty"><Inbox size={20} /><strong>Select a conversation</strong><p>Messages from private chats appear here after sync.</p></div> : <>
            <div className="conversation-detail-heading"><div><strong>{activeConversation.username ? `@${activeConversation.username}` : activeConversation.title || `Telegram user ${activeConversation.peerId}`}</strong><span>{activeConversation.accountName}</span></div></div>
            <div className="message-history" ref={messageHistoryRef}>{loading ? <div className="module-empty">Loading messages…</div> : messages.map((message) => <div key={message.id} className={`chat-message ${message.direction}`}><p>{message.body || '(non-text message)'}</p><small>{formatDateTime(message.sentAt)}</small></div>)}</div>
            <form className="reply-form" onSubmit={(event) => void sendReply(event)}><textarea aria-label="Reply message" rows={2} maxLength={4096} value={reply} onChange={(event) => setReply(event.target.value)} placeholder="Write a reply…" /><button className="button button-primary" type="submit" disabled={!reply.trim() || sending}>{sending ? 'Sending…' : 'Send'}</button></form>
          </>}
        </div>
      </div>
    </section>
  </>
}

function AgentLinksPage() {
  const [links, setLinks] = useState<AgentLink[]>([])
  const [agents, setAgents] = useState<AgentUser[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')

  const load = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true)
    try {
      const [nextLinks, nextAgents] = await Promise.all([
        apiRequest<AgentLink[]>('/api/agent-links'),
        apiRequest<AgentUser[]>('/api/agent-links/agents'),
      ])
      setLinks(nextLinks)
      setAgents(nextAgents)
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => {
    let active = true
    Promise.all([
      apiRequest<AgentLink[]>('/api/agent-links'),
      apiRequest<AgentUser[]>('/api/agent-links/agents'),
    ]).then(([nextLinks, nextAgents]) => {
      if (active) {
        setLinks(nextLinks)
        setAgents(nextAgents)
      }
    }).catch((cause: unknown) => {
      if (active) setError(errorText(cause))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSaving(true)
    setError('')
    const formElement = event.currentTarget
    const form = new FormData(formElement)
    try {
      await apiRequest('/api/agent-links', {
        method: 'POST',
        body: jsonBody({ title: String(form.get('title') ?? '').trim(), agentUserId: String(form.get('agentUserId') ?? '') }),
      })
      formElement.reset()
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  function linkUrl(code: string) {
    return `${window.location.origin}/?ref=${encodeURIComponent(code)}`
  }
  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(linkUrl(code))
      setCopied(code)
      window.setTimeout(() => setCopied(''), 2000)
    } catch (cause) {
      setError(`Could not copy the link: ${errorText(cause)}`)
    }
  }
  async function revoke(link: AgentLink) {
    if (!window.confirm(`Revoke referral link “${link.title}”? Existing leads remain attributed.`)) return
    try {
      await apiRequest(`/api/agent-links/${link.id}`, { method: 'DELETE' })
      await load()
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  return <>
    <PageTitle eyebrow="LEAD ATTRIBUTION" title="Agent Links" description="Create tracked referral forms assigned to an agent. Submitted leads are attributed to that agent." />
    <div className="notice"><Link2 size={16} /><span>Each link opens a public lead form. Views and submitted leads are counted; marketing consent is optional and recorded only when explicitly selected. Local development links work only on this machine—host the app over HTTPS before sharing externally.</span></div>
    <ErrorNotice error={error} />
    <section className="panel module-card">
      <div className="panel-heading"><div><h2>Create a referral link</h2><p>Choose an active workspace user to own attributed leads.</p></div><Plus size={18} className="panel-heading-icon" /></div>
      <form className="module-form agent-link-form" onSubmit={(event) => void create(event)}>
        <label className="field">Link name<input name="title" required maxLength={120} placeholder="Spring referral" /></label>
        <label className="field">Agent<select name="agentUserId" required defaultValue=""><option value="" disabled>Select agent</option>{agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · {agent.email}</option>)}</select></label>
        <button className="button button-primary" type="submit" disabled={saving || !agents.length}>{saving ? 'Creating…' : 'Create link'}</button>
        {!agents.length && !loading && <small className="full muted">No active users are available to assign.</small>}
      </form>
    </section>
    <section className="panel table-panel"><div className="table-topline"><div><strong>Active referral links</strong><span>Public links can be revoked at any time.</span></div><button className="icon-button" aria-label="Refresh links" onClick={() => void load()}><RefreshCw size={15} /></button></div>
      {loading ? <div className="module-empty">Loading links…</div> : links.length ? <div className="table-scroll"><table><thead><tr><th>LINK</th><th>AGENT</th><th>VIEWS</th><th>LEADS</th><th>CREATED</th><th /></tr></thead><tbody>{links.map((link) => <tr key={link.id}><td><div className="link-title-cell"><strong>{link.title}</strong><span>{linkUrl(link.code)}</span></div><div className="row-actions"><button className="small-action subtle" onClick={() => void copy(link.code)}>{copied === link.code ? <Check size={13} /> : <Clipboard size={13} />}{copied === link.code ? 'Copied' : 'Copy link'}</button><a className="small-action subtle" href={linkUrl(link.code)} target="_blank" rel="noreferrer">Preview</a></div></td><td>{link.agent.name}<span className="muted">{link.agent.email}</span></td><td>{link.viewCount}</td><td>{link.leadCount}</td><td>{formatDate(link.createdAt)}</td><td><button className="icon-button danger-hover" aria-label={`Revoke ${link.title}`} onClick={() => void revoke(link)}><Trash2 size={15} /></button></td></tr>)}</tbody></table></div> : <div className="module-empty"><Link2 size={20} /><strong>No referral links yet</strong><p>Create a link to start attributing incoming leads.</p></div>}
    </section>
  </>
}

function TemplatesPage() {
  const [templates, setTemplates] = useState<Template[]>([])
  const [editing, setEditing] = useState('')
  const [name, setName] = useState('')
  const [category, setCategory] = useState('')
  const [body, setBody] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      setTemplates(await apiRequest<Template[]>('/api/message-templates'))
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    }
  }, [])
  useEffect(() => {
    let active = true
    apiRequest<Template[]>('/api/message-templates')
      .then((data) => { if (active) setTemplates(data) })
      .catch((cause: unknown) => { if (active) setError(errorText(cause)) })
    return () => { active = false }
  }, [])

  function reset() {
    setEditing('')
    setName('')
    setCategory('')
    setBody('')
  }
  function edit(template: Template) {
    setEditing(template.id)
    setName(template.name)
    setCategory(template.category)
    setBody(template.body)
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await apiRequest(editing ? `/api/message-templates/${editing}` : '/api/message-templates', {
        method: editing ? 'PUT' : 'POST',
        body: jsonBody({ name, category, body }),
      })
      reset()
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }
  async function remove(template: Template) {
    if (!window.confirm(`Delete template “${template.name}”?`)) return
    try {
      await apiRequest(`/api/message-templates/${template.id}`, { method: 'DELETE' })
      if (editing === template.id) reset()
      await load()
    } catch (cause) {
      setError(errorText(cause))
    }
  }

  return <>
    <PageTitle eyebrow="MESSAGING TOOLS" title="Message Templates" description="Create and reuse saved message text. Templates do not send messages on their own." />
    <div className="notice"><MessageSquareText size={16} /><span>Choose a saved template or write a custom message when setting up a campaign. Spintax picks one option per sent message; {'{{name}}'} and {'{{link}}'} are filled at delivery.</span></div>
    <ErrorNotice error={error} />
    <div className="content-grid module-grid">
      <section className="panel module-card">
        <div className="panel-heading"><div><h2>{editing ? 'Edit template' : 'Create template'}</h2><p>Keep messages clear and relevant.</p></div>{editing && <button className="icon-button" aria-label="Cancel edit" onClick={reset}><X size={15} /></button>}</div>
        <form className="module-form" onSubmit={(event) => void save(event)}>
          <label className="field full">Template name<input value={name} onChange={(event) => setName(event.target.value)} required maxLength={160} /></label>
          <label className="field full">Category<input value={category} onChange={(event) => setCategory(event.target.value)} maxLength={80} placeholder="Support, follow-up, etc." /></label>
          <label className="field full">Message text<textarea value={body} onChange={(event) => setBody(event.target.value)} required maxLength={5000} rows={7} /><small>Spintax: {'{Hi|Hello|Hey}'} picks one option per message. Variables: {'{{name}}'} is the recipient name; {'{{link}}'} is the campaign URL.</small></label>
          <button className="button button-primary full" type="submit" disabled={busy}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Save template'}</button>
        </form>
      </section>
      <section className="panel module-card template-list-panel">
        <div className="panel-heading"><div><h2>Saved templates</h2><p>{templates.length} template{templates.length === 1 ? '' : 's'}</p></div><button className="icon-button" aria-label="Refresh templates" onClick={() => void load()}><RefreshCw size={15} /></button></div>
        {templates.length ? <div className="template-list">{templates.map((template) => <article className="template-item" key={template.id}><div className="template-heading"><div><strong>{template.name}</strong><span>{template.category || 'Uncategorized'} · Updated {formatDate(template.updatedAt)}</span></div><div className="row-actions"><button className="small-action subtle" onClick={() => edit(template)}>Edit</button><button className="icon-button danger-hover" aria-label={`Delete ${template.name}`} onClick={() => void remove(template)}><Trash2 size={14} /></button></div></div><p>{template.body}</p></article>)}</div> : <div className="module-empty"><FileText size={20} /><strong>No saved templates</strong><p>Create one for text you reuse.</p></div>}
      </section>
    </div>
  </>
}

function UsersRolesPage() {
  const [users, setUsers] = useState<WorkspaceUser[]>([])
  const [roles, setRoles] = useState<Role[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const [nextUsers, nextRoles] = await Promise.all([
        apiRequest<WorkspaceUser[]>('/api/users'),
        apiRequest<Role[]>('/api/roles'),
      ])
      setUsers(nextUsers)
      setRoles(nextRoles)
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    }
  }, [])
  useEffect(() => {
    let active = true
    Promise.all([
      apiRequest<WorkspaceUser[]>('/api/users'),
      apiRequest<Role[]>('/api/roles'),
    ]).then(([nextUsers, nextRoles]) => {
      if (active) {
        setUsers(nextUsers)
        setRoles(nextRoles)
      }
    }).catch((cause: unknown) => {
      if (active) setError(errorText(cause))
    })
    return () => { active = false }
  }, [])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const formElement = event.currentTarget
    const form = new FormData(formElement)
    setBusy(true)
    setError('')
    try {
      await apiRequest('/api/users', {
        method: 'POST',
        body: jsonBody({
          name: String(form.get('name') ?? '').trim(),
          email: String(form.get('email') ?? '').trim(),
          password: String(form.get('password') ?? ''),
          roleId: String(form.get('roleId') ?? ''),
        }),
      })
      formElement.reset()
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  async function update(event: FormEvent<HTMLFormElement>, user: WorkspaceUser) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    try {
      await apiRequest(`/api/users/${user.id}`, {
        method: 'PATCH',
        body: jsonBody({
          name: String(form.get('name') ?? '').trim(),
          status: String(form.get('status') ?? 'active'),
          roleId: String(form.get('roleId') ?? ''),
          password: String(form.get('password') ?? ''),
        }),
      })
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  return <>
    <PageTitle eyebrow="ADMINISTRATION" title="Users & Roles" description="Manage workspace access, role assignments, account status, and password resets." />
    <div className="notice"><LockKeyhole size={16} /><span>Only an active super administrator can manage users. Passwords are hashed before storage; changing access revokes the user’s existing sessions.</span></div>
    <ErrorNotice error={error} />
    <section className="panel module-card">
      <div className="panel-heading"><div><h2>Add workspace user</h2><p>Initial password must be at least 12 characters.</p></div><Users size={18} className="panel-heading-icon" /></div>
      <form className="module-form user-create-form" onSubmit={(event) => void create(event)}>
        <label className="field">Full name<input name="name" required maxLength={120} /></label>
        <label className="field">Email<input name="email" type="email" required maxLength={254} /></label>
        <label className="field">Initial password<input name="password" type="password" required minLength={12} maxLength={200} autoComplete="new-password" /></label>
        <label className="field">Role<select name="roleId" required defaultValue=""><option value="" disabled>Select role</option>{roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>
        <button className="button button-primary" type="submit" disabled={busy || !roles.length}>{busy ? 'Saving…' : 'Add user'}</button>
      </form>
    </section>
    <section className="panel table-panel"><div className="table-topline"><div><strong>Workspace users</strong><span>Role definitions are fixed system roles; assignments can be changed per user.</span></div><button className="icon-button" aria-label="Refresh users" onClick={() => void load()}><RefreshCw size={15} /></button></div>
      {users.length ? <div className="user-list">{users.map((user) => <form className="user-row" key={user.id} onSubmit={(event) => void update(event, user)}>
        <div className="user-identity"><strong>{user.name}</strong><span>{user.email}</span><small>Last login: {formatDateTime(user.lastLoginAt)}</small></div>
        <label className="field">Name<input name="name" defaultValue={user.name} required maxLength={120} /></label>
        <label className="field">Role<select name="roleId" defaultValue={user.roles[0]?.id ?? ''} required>{roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>
        <label className="field">Status<select name="status" defaultValue={user.status}><option value="active">Active</option><option value="disabled">Disabled</option><option value="locked">Locked</option></select></label>
        <label className="field">Reset password<input name="password" type="password" minLength={12} maxLength={200} autoComplete="new-password" placeholder="Leave blank to keep" /></label>
        <button className="button button-secondary" type="submit" disabled={busy}>Save</button>
      </form>)}</div> : <div className="module-empty"><Users size={20} /><strong>No users found</strong><p>Users you create appear here.</p></div>}
    </section>
    <section className="panel role-reference"><div className="panel-heading"><div><h2>Available roles</h2><p>Built-in access groups used by API authorization.</p></div></div><div className="role-list">{roles.map((role) => <div key={role.id}><strong>{role.name}</strong><span>{role.description}</span></div>)}</div></section>
  </>
}
