import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  Activity, AlertTriangle, ArrowDownToLine, ArrowUpRight, BarChart3, Bot, Building2, Check,
  ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Clock3, Command, ContactRound,
  FileText, Filter, Globe2, Inbox, LayoutDashboard, Link2, LockKeyhole, LogOut,
  Menu, MessageSquareText, MoreHorizontal, Network, Plus, Search, Send, Settings,
  ShieldAlert, ShieldCheck, SlidersHorizontal, Sparkles, Trash2, Users, X, Zap,
  type LucideIcon,
} from 'lucide-react'
import { ApiError, apiRequest, jsonBody } from './api'
import { parseCsv } from './csv'
import { extractPhoneNumbersFromZip } from './zipPhoneNumbers'
import { OperationalScreen, PublicLeadForm } from './OperationalScreens'
import './App.css'

type ProxyEntry = {
  id: string; host: string; port: number; protocol: 'SOCKS5' | 'HTTP' | 'HTTPS'
  country: string; city: string; boundAccount: string; status: string; ping: number | null; createdAt: string
}
type Recipient = {
  id: string; name: string; phoneNumber: string
  consent: boolean; consentSource: string; addedAt: string
}
type Campaign = {
  id: string; name: string; description: string; recipientCount: number; sentCount: number; failedCount: number
  schedule: string; status: 'Draft' | 'Scheduled' | 'Running' | 'Paused' | 'Completed' | 'Cancelled' | 'Archived' | 'Failed'
  reviewRequired: boolean; lastFailure: string; createdAt: string
}
type TelegramAccount = {
  id: string; accountName: string; phoneNumber: string; telegramUserId: string; username: string
  status: string; connectionStatus: string; dailyMessageLimit: number; messagesSentToday: number
  totalMessagesSent: number; lastActivityAt: string; createdAt: string; hasSession: boolean
}
type ActivityItem = { id: string; message: string; createdAt: string }
type MessageTemplate = { id: string; name: string; category: string; body: string }
type User = { id: string; email: string; name: string; roles?: string[] }
type Summary = { proxies: number; recipients: number; eligible: number; campaigns: number; scheduled: number; accounts: number; messagesSent: number | null }
type Workspace = { proxies: ProxyEntry[]; recipients: Recipient[]; campaigns: Campaign[]; accounts: TelegramAccount[]; activity: ActivityItem[] }
type ProxyInput = Pick<ProxyEntry, 'host' | 'port' | 'protocol' | 'country' | 'city'>
type TelegramAccountInput = Pick<TelegramAccount, 'accountName' | 'phoneNumber'>
type RecipientInput = Pick<Recipient, 'name' | 'phoneNumber'>
type CampaignInput = {
  name: string; description: string; message: string; link: string; recipientIds: string[]; accountIds: string[]; scheduleAt: string
}
type Screen = 'Dashboard' | 'Telegram Accounts' | 'Proxies / Connection Settings' | 'Campaigns' | 'Recipients' | 'Warmup & Account Health' | 'Phone Checker' | 'Logs' | 'Inbox' | 'Agent Links' | 'Message Templates' | 'Reports' | 'Settings' | 'Users & Roles' | 'Activity History'
type Dialog = 'proxy' | 'telegramAccount' | 'recipient' | 'campaign' | null

const emptyWorkspace: Workspace = { proxies: [], recipients: [], campaigns: [], accounts: [], activity: [] }
const emptySummary: Summary = { proxies: 0, recipients: 0, eligible: 0, campaigns: 0, scheduled: 0, accounts: 0, messagesSent: null }
const navGroups: { label: string; links: { label: Screen; icon: LucideIcon }[] }[] = [
  { label: 'MAIN', links: [
    { label: 'Dashboard', icon: LayoutDashboard }, { label: 'Telegram Accounts', icon: Bot },
    { label: 'Proxies / Connection Settings', icon: Network }, { label: 'Campaigns', icon: Send },
    { label: 'Recipients', icon: ContactRound }, { label: 'Warmup & Account Health', icon: ShieldCheck },
    { label: 'Phone Checker', icon: Search }, { label: 'Logs', icon: FileText },
    { label: 'Inbox', icon: Inbox }, { label: 'Agent Links', icon: Link2 },
  ] },
  { label: 'TOOLS', links: [
    { label: 'Message Templates', icon: MessageSquareText }, { label: 'Reports', icon: BarChart3 },
    { label: 'Settings', icon: Settings },
  ] },
  { label: 'ADMINISTRATION', links: [
    { label: 'Users & Roles', icon: Users }, { label: 'Activity History', icon: Activity },
  ] },
]

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'The request could not be completed.'
}

function formatDate(value: string) {
  if (!value) return 'Not scheduled'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value))
}

function formatDateTime(value: string) {
  if (!value) return 'Not scheduled'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function localScheduleMinimum() {
  const future = new Date(Date.now() + 60_000)
  future.setMinutes(future.getMinutes() - future.getTimezoneOffset())
  return future.toISOString().slice(0, 16)
}

function App() {
  const [workspace, setWorkspace] = useState<Workspace>(emptyWorkspace)
  const [totals, setTotals] = useState<Summary>(emptySummary)
  const [user, setUser] = useState<User | null>(null)
  const [authState, setAuthState] = useState<'loading' | 'signedOut' | 'ready' | 'unavailable'>('loading')
  const [serverIssue, setServerIssue] = useState('')
  const [screen, setScreen] = useState<Screen>('Dashboard')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [query, setQuery] = useState('')
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [toast, setToast] = useState('')
  const [showSetup, setShowSetup] = useState(true)

  const refreshWorkspace = useCallback(async () => {
    const [summary, proxies, recipients, campaigns, accounts, activity] = await Promise.all([
      apiRequest<Summary>('/api/summary'),
      apiRequest<ProxyEntry[]>('/api/proxies'),
      apiRequest<Recipient[]>('/api/recipients'),
      apiRequest<Campaign[]>('/api/campaigns'),
      apiRequest<TelegramAccount[]>('/api/telegram-accounts'),
      apiRequest<ActivityItem[]>('/api/activity'),
    ])
    setTotals(summary)
    setWorkspace({ proxies, recipients, campaigns, accounts, activity })
    setServerIssue('')
  }, [])

  useEffect(() => {
    let active = true
    apiRequest<{ user: User }>('/api/auth/me')
      .then(async ({ user: signedInUser }) => {
        if (!active) return
        setUser(signedInUser)
        await refreshWorkspace()
        if (active) setAuthState('ready')
      })
      .catch((error: unknown) => {
        if (!active) return
        if (error instanceof ApiError && error.status === 401) {
          setAuthState('signedOut')
          return
        }
        setServerIssue(errorText(error))
        setAuthState('unavailable')
      })
    return () => { active = false }
  }, [refreshWorkspace])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(''), 3500)
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setScreen('Recipients')
        window.setTimeout(() => document.getElementById('recipient-search')?.focus(), 0)
      }
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [])

  async function signIn(email: string, password: string) {
    const result = await apiRequest<{ user: User }>('/api/auth/login', { method: 'POST', body: jsonBody({ email, password }) })
    setUser(result.user)
    await refreshWorkspace()
    setAuthState('ready')
  }

  async function signOut() {
    try {
      await apiRequest<void>('/api/auth/logout', { method: 'POST' })
      setUser(null)
      setWorkspace(emptyWorkspace)
      setTotals(emptySummary)
      setAuthState('signedOut')
    } catch (error) {
      setToast(errorText(error))
    }
  }

  async function mutate(message: string, action: () => Promise<unknown>) {
    try {
      await action()
      await refreshWorkspace()
      setToast(message)
      return ''
    } catch (error) {
      const messageText = errorText(error)
      setToast(messageText)
      return messageText
    }
  }

  function addProxy(value: ProxyInput) {
    return mutate(`Added ${value.protocol} proxy ${value.host}:${value.port}`, () =>
      apiRequest('/api/proxies', { method: 'POST', body: jsonBody(value) }),
    )
  }

  function checkProxy(proxy: ProxyEntry) {
    return mutate(`Telegram route verified for ${proxy.host}:${proxy.port}`, () =>
      apiRequest(`/api/proxies/${proxy.id}/check`, { method: 'POST' }),
    ).then(async (result) => {
      if (result) {
        try {
          await refreshWorkspace()
        } catch (error) {
          setServerIssue(errorText(error))
        }
      }
      return result
    })
  }

  function addRecipient(value: RecipientInput) {
    return mutate(`Added recipient ${value.name}`, () =>
      apiRequest('/api/recipients', { method: 'POST', body: jsonBody(value) }),
    )
  }

  function addTelegramAccount(value: TelegramAccountInput) {
    return mutate(`Added Telegram account ${value.accountName}`, () =>
      apiRequest('/api/telegram-accounts', { method: 'POST', body: jsonBody(value) }),
    )
  }

  async function importTelegramAccounts(phoneNumbers: string[]) {
    const result = await apiRequest<{ imported: number; skipped: number }>('/api/telegram-accounts/import', {
      method: 'POST',
      body: jsonBody({ phoneNumbers }),
    })
    await refreshWorkspace()
    return result
  }

  function setTelegramDailyLimit(account: TelegramAccount, dailyMessageLimit: number) {
    return mutate(`Updated ${account.accountName} daily message limit to ${dailyMessageLimit}`, () =>
      apiRequest(`/api/telegram-accounts/${account.id}/daily-limit`, {
        method: 'PATCH',
        body: jsonBody({ dailyMessageLimit }),
      }),
    )
  }

  function setTelegramDailyLimitBulk(accountIds: string[], dailyMessageLimit: number) {
    return mutate(`Updated daily message limit to ${dailyMessageLimit} for ${accountIds.length} Telegram accounts`, () =>
      apiRequest('/api/telegram-accounts/bulk-daily-limit', {
        method: 'PATCH',
        body: jsonBody({ accountIds, dailyMessageLimit }),
      }),
    )
  }

  function removeRecipients(ids: string[]) {
    return mutate(`Removed ${ids.length} recipients`, () =>
      apiRequest('/api/recipients/bulk-delete', { method: 'POST', body: jsonBody({ ids }) }),
    )
  }

  function addCampaign(value: CampaignInput) {
    return mutate(`Created campaign “${value.name}”`, () =>
      apiRequest('/api/campaigns', { method: 'POST', body: jsonBody(value) }),
    )
  }

  function removeProxy(proxy: ProxyEntry) {
    if (!window.confirm(`Remove proxy ${proxy.host}:${proxy.port}?`)) return
    void mutate(`Removed proxy ${proxy.host}:${proxy.port}`, () => apiRequest(`/api/proxies/${proxy.id}`, { method: 'DELETE' }))
  }

  function removeTelegramAccount(account: TelegramAccount) {
    if (!window.confirm(`Remove Telegram account ${account.accountName}?`)) return
    void mutate(`Removed Telegram account ${account.accountName}`, () =>
      apiRequest(`/api/telegram-accounts/${account.id}`, { method: 'DELETE' }),
    )
  }

  function removeRecipient(recipient: Recipient) {
    if (!window.confirm(`Remove ${recipient.name} (${recipient.phoneNumber}) from recipients?`)) return
    void mutate(`Removed recipient ${recipient.name}`, () => apiRequest(`/api/recipients/${recipient.id}`, { method: 'DELETE' }))
  }

  function changeConsent(recipient: Recipient, consent: boolean) {
    if (consent && !window.confirm(`Confirm that ${recipient.name} explicitly opted in to relevant Telegram messages before recording consent.`)) return
    void mutate(consent ? `Consent recorded for ${recipient.name}` : `Consent revoked for ${recipient.name}`, () =>
      apiRequest(`/api/recipients/${recipient.id}/consent`, { method: 'PATCH', body: jsonBody({ consent, source: 'administrator action' }) }),
    )
  }

  function updateCampaign(campaign: Campaign, status: Campaign['status']) {
    const apiStatus = status.toLowerCase()
    void mutate(`Changed “${campaign.name}” to ${status.toLowerCase()}`, () =>
      apiRequest(`/api/campaigns/${campaign.id}/status`, { method: 'PATCH', body: jsonBody({ status: apiStatus }) }),
    )
  }

  function removeCampaign(campaign: Campaign) {
    if (!window.confirm(`Delete campaign “${campaign.name}”? Any pending messages will be cancelled.`)) return
    void mutate(`Deleted campaign “${campaign.name}”`, () => apiRequest(`/api/campaigns/${campaign.id}`, { method: 'DELETE' }))
  }

  function importProxies(file: File) {
    const reader = new FileReader()
    reader.onerror = () => setToast('Could not read the selected CSV file.')
    reader.onload = () => {
      void (async () => {
        try {
          const csvRows = parseCsv(String(reader.result ?? ''))
          if (csvRows.length < 2) throw new Error('The CSV must include a header row and at least one proxy.')
          const headers = csvRows[0].map((header) => header.trim().toLowerCase())
          const column = (name: string) => headers.findIndex((header) => header === name)
          const hostIndex = column('host')
          const portIndex = column('port')
          const protocolIndex = column('protocol')
          if ([hostIndex, portIndex, protocolIndex].some((index) => index < 0)) throw new Error('Proxy CSV needs host, port, and protocol columns.')
          const proxies = csvRows.slice(1).flatMap((cells) => {
            const host = (cells[hostIndex] ?? '').trim()
            const port = Number(cells[portIndex])
            const protocol = (cells[protocolIndex] ?? '').trim().toUpperCase()
            if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !['SOCKS5', 'HTTP', 'HTTPS'].includes(protocol)) return []
            return [{
              host, port, protocol,
              city: column('city') < 0 ? '' : (cells[column('city')] ?? '').trim(),
              country: column('country') < 0 ? '' : (cells[column('country')] ?? '').trim(),
            }]
          })
          if (!proxies.length) throw new Error('No valid proxy rows found. Check hosts, ports, and protocols.')
          const result = await apiRequest<{ imported: number; skipped: number }>('/api/proxies/import', { method: 'POST', body: jsonBody({ proxies }) })
          await refreshWorkspace()
          setToast(`Imported ${result.imported} proxies; skipped ${result.skipped} duplicates.`)
        } catch (error) {
          setToast(errorText(error))
        }
      })()
    }
    reader.readAsText(file)
  }

  function importRecipients(file: File) {
    const reader = new FileReader()
    reader.onerror = () => setToast('Could not read the selected CSV file.')
    reader.onload = () => {
      void (async () => {
        try {
          const csvRows = parseCsv(String(reader.result ?? ''))
          if (csvRows.length < 2) throw new Error('The CSV must include a header row and at least one recipient.')
          const headers = csvRows[0].map((header) => header.trim().toLowerCase().replace(/[\s-]+/g, '_'))
          const index = (names: string[]) => headers.findIndex((header) => names.includes(header))
          const nameIndex = index(['name', 'full_name', 'contact_name', 'recipient_name'])
          const firstNameIndex = index(['first_name', 'firstname'])
          const lastNameIndex = index(['last_name', 'lastname'])
          const phoneIndex = index(['phone_number', 'phone', 'number', 'mobile', 'mobile_number', 'phone_no', 'mobile_no', 'contact_number', 'telephone'])
          const consentIndex = index(['consent', 'opt_in', 'consent_status'])
          if ((nameIndex < 0 && firstNameIndex < 0) || phoneIndex < 0) {
            throw new Error('CSV needs a name (or first_name) and phone_number column. Add a consent column only for contacts with documented opt-in.')
          }
          const seen = new Set<string>()
          const rows = csvRows.slice(1).flatMap((cells) => {
            const name = nameIndex >= 0
              ? (cells[nameIndex] ?? '').trim()
              : [cells[firstNameIndex], lastNameIndex >= 0 ? cells[lastNameIndex] : ''].filter(Boolean).join(' ').trim()
            const phoneNumber = (cells[phoneIndex] ?? '').trim()
            const phoneKey = phoneNumber.replace(/[\s().-]/g, '').replace(/^00/, '+')
            if (!name || !phoneNumber || seen.has(phoneKey)) return []
            seen.add(phoneKey)
            const consent = ['true', 'yes', '1', 'opted-in', 'opted_in', 'consented'].includes((cells[consentIndex] ?? '').trim().toLowerCase())
            return [{
              name, phoneNumber, consent, consentSource: consent ? `CSV import: ${file.name}` : '',
            }]
          })
          if (!rows.length) throw new Error('No valid name and phone number rows were found in this CSV.')
          const result = await apiRequest<{ imported: number; skipped: number }>('/api/recipients/import', {
            method: 'POST', body: jsonBody({ fileName: file.name, rows }),
          })
          await refreshWorkspace()
          setToast(`Imported ${result.imported} recipients; skipped ${result.skipped} duplicates.`)
        } catch (error) {
          setToast(errorText(error))
        }
      })()
    }
    reader.readAsText(file)
  }

  async function exportWorkspace() {
    try {
      const data = await apiRequest<unknown>('/api/workspace/export')
      downloadFile('telecrm-workspace-data.json', JSON.stringify(data, null, 2), 'application/json')
    } catch (error) {
      setToast(errorText(error))
    }
  }

  function exportRecipients() {
    const header = ['name', 'phone_number', 'consent']
    const rows = workspace.recipients.map((item) => [item.name, item.phoneNumber, item.consent ? 'yes' : 'no'])
    downloadFile('telecrm-recipients.csv', [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n'), 'text/csv')
  }

  const visibleRecipients = useMemo(() => workspace.recipients.filter((recipient) =>
    [recipient.name, recipient.phoneNumber].join(' ').toLowerCase().includes(query.toLowerCase()),
  ), [workspace.recipients, query])

  function renderContent() {
    if (screen === 'Dashboard') return <Dashboard name={user?.name ?? 'Admin'} workspace={workspace} totals={totals} onNavigate={setScreen} onExport={() => void exportWorkspace()} showSetup={showSetup} onDismissSetup={() => setShowSetup(false)} />
    if (screen === 'Telegram Accounts') return <TelegramAccounts accounts={workspace.accounts} onAdd={() => setDialog('telegramAccount')} onImportZip={importTelegramAccounts} onRemove={removeTelegramAccount} onRefresh={refreshWorkspace} onToast={setToast} onSetDailyLimit={setTelegramDailyLimit} onSetBulkDailyLimit={setTelegramDailyLimitBulk} />
    if (screen === 'Proxies / Connection Settings') return <Proxies proxies={workspace.proxies} onAdd={() => setDialog('proxy')} onRemove={removeProxy} onCheck={checkProxy} onImport={importProxies} />
    if (screen === 'Recipients') return <Recipients recipients={visibleRecipients} total={totals.recipients} eligible={totals.eligible} query={query} setQuery={setQuery} onAdd={() => setDialog('recipient')} onImport={importRecipients} onExport={exportRecipients} onRemove={removeRecipient} onBulkRemove={removeRecipients} onConsentChange={changeConsent} />
    if (screen === 'Campaigns') return <Campaigns campaigns={workspace.campaigns} recipients={workspace.recipients} accounts={workspace.accounts} onAdd={() => setDialog('campaign')} onUpdate={updateCampaign} onDelete={removeCampaign} />
    if (screen === 'Activity History' || screen === 'Logs') return <ActivityPage activity={workspace.activity} />
    if (screen === 'Settings') return <SettingsPage onExport={() => void exportWorkspace()} />
    if (screen === 'Warmup & Account Health' || screen === 'Phone Checker' || screen === 'Inbox'
      || screen === 'Agent Links' || screen === 'Message Templates' || screen === 'Users & Roles') {
      return <OperationalScreen screen={screen} accounts={workspace.accounts} />
    }
    return <ComingSoon screen={screen} />
  }

  const referralCode = new URLSearchParams(window.location.search).get('ref')
  if (referralCode !== null) return <PublicLeadForm code={referralCode} />
  if (authState === 'loading') return <AuthMessage title="Connecting to TeleCRM" description="Checking the database-backed workspace session." />
  if (authState === 'unavailable') return <AuthMessage title="Database connection unavailable" description={serverIssue || 'The API could not be reached.'} action="Retry connection" onAction={() => window.location.reload()} />
  if (authState === 'signedOut') return <LoginPage onSubmit={signIn} onRetry={() => window.location.reload()} />

  return (
    <div className="app-shell">
      {mobileNavOpen && <button className="mobile-backdrop" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)} />}
      <aside className={`sidebar ${mobileNavOpen ? 'sidebar-open' : ''}`}>
        <div className="brand-row"><div className="brand-mark"><Send size={17} fill="currentColor" /></div><span className="brand-name">tele<span>crm</span></span><button className="icon-button sidebar-close" aria-label="Close navigation" onClick={() => setMobileNavOpen(false)}><X size={17} /></button></div>
        <div className="workspace-picker"><div className="workspace-avatar">T</div><div className="workspace-copy"><strong>TeleCRM Workspace</strong><span>Local SQLite workspace</span></div><ChevronDown size={15} /></div>
        <nav className="side-nav" aria-label="Main navigation">
          {navGroups.map((group) => <section className="nav-group" key={group.label}><p className="nav-label">{group.label}</p>{group.links.map(({ label, icon: Icon }) => <button key={label} className={`nav-link ${screen === label ? 'active' : ''}`} onClick={() => { setScreen(label); setMobileNavOpen(false); setQuery('') }}><Icon size={17} strokeWidth={1.8} /><span>{label}</span>{label === 'Recipients' && totals.recipients > 0 && <span className="nav-count">{totals.recipients}</span>}</button>)}</section>)}
        </nav>
        <div className="sidebar-bottom"><div className="plan-card"><div className="plan-icon"><Sparkles size={16} /></div><div><strong>Workspace database</strong><span>Local SQLite file</span></div><ChevronRight size={15} /></div><div className="profile-row"><div className="profile-avatar">{user?.name.slice(0, 1).toUpperCase() ?? 'A'}</div><div className="profile-copy"><strong>{user?.name ?? 'Administrator'}</strong><span>{user?.email}</span></div><button className="icon-button" aria-label="Sign out" title="Sign out" onClick={() => void signOut()}><LogOut size={15} /></button></div></div>
      </aside>
      <main className="main-area">
        <header className="topbar"><div className="breadcrumb"><button className="icon-button mobile-menu" aria-label="Open navigation" onClick={() => setMobileNavOpen(true)}><Menu size={19} /></button><span>Workspace</span><ChevronRight size={14} /><strong>{screen}</strong></div><div className="topbar-actions"><button className="command-search" onClick={() => { setScreen('Recipients'); window.setTimeout(() => document.getElementById('recipient-search')?.focus(), 0) }}><Search size={16} /><span>Find recipients</span><kbd><Command size={11} /> K</kbd></button><div className="top-avatar">{user?.name.slice(0, 1).toUpperCase() ?? 'A'}</div></div></header>
        <div className="page-wrap">{serverIssue && <div className="notice error-notice"><AlertTriangle size={17} /><span>{serverIssue}</span><button className="text-button" onClick={() => void refreshWorkspace()}>Retry</button></div>}{renderContent()}</div>
      </main>
      {dialog && <FormDialog type={dialog} onClose={() => setDialog(null)} onProxy={addProxy} onTelegramAccount={addTelegramAccount} onRecipient={addRecipient} onCampaign={addCampaign} recipients={workspace.recipients} accounts={workspace.accounts} />}
      {toast && <div className="toast"><Check size={16} />{toast}</div>}
    </div>
  )
}

function Dashboard({ name, workspace, totals, onNavigate, onExport, showSetup, onDismissSetup }: { name: string; workspace: Workspace; totals: Summary; onNavigate: (screen: Screen) => void; onExport: () => void; showSetup: boolean; onDismissSetup: () => void }) {
  const recent = workspace.activity.slice(0, 5)
  const campaigns = workspace.campaigns.slice(0, 4)
  return <>
    <div className="page-heading"><div><div className="eyebrow"><span className="live-dot" /> WORKSPACE OVERVIEW</div><h1>Good morning, {name.split(' ')[0]} <span className="wave">✦</span></h1><p>Here’s what’s happening across your workspace today.</p></div><button className="button button-secondary" onClick={onExport}><ArrowDownToLine size={16} /> Export overview</button></div>
    {showSetup && <div className="welcome-strip"><div className="welcome-icon"><Zap size={19} /></div><div className="welcome-copy"><strong>Your workspace is ready to set up</strong><span>Add consented recipients or configure an authorized connection.</span></div><button className="text-button" onClick={() => onNavigate('Recipients')}>Add recipients <ArrowUpRight size={15} /></button><button className="strip-close" aria-label="Dismiss setup message" onClick={onDismissSetup}><X size={16} /></button></div>}
    <div className="stats-grid">
      <StatCard label="Total recipients" value={totals.recipients} detail={`${totals.eligible} with recorded consent`} icon={ContactRound} color="blue" />
      <StatCard label="Campaigns" value={totals.campaigns} detail={`${totals.scheduled} queued or sending`} icon={Send} color="violet" />
      <StatCard label="Connections" value={totals.proxies} detail="Configured proxies" icon={Network} color="cyan" />
      <StatCard label="Messages sent" value={totals.messagesSent ?? '—'} detail={totals.messagesSent === null ? 'Connect a Telegram account' : 'Sent from connected accounts'} icon={MessageSquareText} color="green" />
    </div>
    <div className="content-grid dashboard-grid">
      <section className="panel performance-panel"><div className="panel-heading"><div><h2>Campaign activity</h2><p>Scheduled Telegram campaigns and delivery status</p></div><button className="button button-quiet" onClick={() => onNavigate('Campaigns')}>View campaigns <ChevronRight size={14} /></button></div>
        {campaigns.length ? <div className="campaign-overview-list">{campaigns.map((campaign) => <div className="campaign-overview-row" key={campaign.id}><span className="campaign-symbol"><Send size={16} /></span><div className="campaign-overview-copy"><strong>{campaign.name}</strong><span>{campaign.sentCount}/{campaign.recipientCount} sent · {formatDateTime(campaign.schedule)}</span></div><StatusPill status={campaign.reviewRequired && ['Scheduled', 'Running', 'Paused'].includes(campaign.status) ? 'Review consent' : campaign.status} /></div>)}</div> : <EmptyState icon={BarChart3} title="No campaign activity yet" description="Schedule a message for selected recipients who have opted in." action="Create campaign" onClick={() => onNavigate('Campaigns')} />}
        <div className="chart-placeholder" aria-label="Detailed delivery analytics are not implemented"><div className="chart-lines"><span /><span /><span /><span /></div><div className="chart-empty"><BarChart3 size={19} /><span>Detailed delivery analytics are not available yet.</span></div></div>
      </section>
      <section className="panel health-panel"><div className="panel-heading"><div><h2>Workspace health</h2><p>Database and setup overview</p></div><CircleHelp size={17} className="panel-heading-icon" /></div>
        <div className="health-score"><div className="health-ring"><span>Ready</span></div><div><strong>SQLite database connected</strong><span>Review actual account connection state and recent activity.</span></div></div>
        <HealthRow label="Database" value="Connected" good /><HealthRow label="Connected Telegram accounts" value={String(workspace.accounts.filter((account) => account.connectionStatus === 'connected').length)} good={workspace.accounts.some((account) => account.connectionStatus === 'connected')} /><HealthRow label="Eligible recipients" value={String(totals.eligible)} good />
      </section>
      <section className="panel activity-panel"><div className="panel-heading"><div><h2>Recent activity</h2><p>Latest database changes</p></div><button className="button button-quiet" onClick={() => onNavigate('Activity History')}>View all <ChevronRight size={14} /></button></div>
        {recent.length ? <div className="activity-list">{recent.map((item) => <ActivityRow key={item.id} item={item} />)}</div> : <EmptyState icon={Activity} title="No activity to show" description="Workspace changes will appear here." />}
      </section>
      <section className="panel compliance-panel"><div className="panel-heading"><div><h2>Consent & compliance</h2><p>Recipient permission overview</p></div><ShieldCheck size={18} className="panel-heading-icon" /></div>
        <div className="consent-summary"><div className="consent-number">{totals.eligible}<span> / {totals.recipients}</span></div><span>recipients with permission and no suppression</span></div><div className="consent-bar"><span style={{ width: `${totals.recipients ? (totals.eligible / totals.recipients) * 100 : 0}%` }} /></div><div className="compliance-note"><ShieldAlert size={15} /><span>Campaigns only include recipients whose current consent is granted and who are not suppressed.</span></div>
      </section>
    </div>
  </>
}

function HealthRow({ label, value, good = false }: { label: string; value: string; good?: boolean }) {
  return <div className="health-check"><span className={good ? 'check-icon' : 'pending-icon'}>{good ? <Check size={13} /> : <Clock3 size={13} />}</span><span>{label}</span><span className={`health-value ${good ? '' : 'pending'}`}>{value}</span></div>
}

function StatCard({ label, value, detail, icon: Icon, color }: { label: string; value: ReactNode; detail: string; icon: LucideIcon; color: string }) {
  return <div className="stat-card"><div className={`stat-icon ${color}`}><Icon size={18} /></div><div className="stat-label">{label}<span className="stat-more"><MoreHorizontal size={17} /></span></div><div className="stat-value">{value}</div><div className="stat-detail">{detail}</div></div>
}

function Proxies({ proxies, onAdd, onRemove, onCheck, onImport }: { proxies: ProxyEntry[]; onAdd: () => void; onRemove: (proxy: ProxyEntry) => void; onCheck: (proxy: ProxyEntry) => Promise<string>; onImport: (file: File) => void }) {
  const [filter, setFilter] = useState('All')
  const [checkingId, setCheckingId] = useState('')
  const shown = proxies.filter((proxy) => filter === 'All' || proxy.protocol === filter)
  async function check(proxy: ProxyEntry) {
    setCheckingId(proxy.id)
    try {
      await onCheck(proxy)
    } finally {
      setCheckingId('')
    }
  }
  return <>
    <PageTitle eyebrow="CONNECTIONS" title="Proxies & connections" description="Manage proxy connection records for authorized accounts." action={<button className="button button-primary" onClick={onAdd}><Plus size={16} /> Add proxy</button>} />
    <div className="notice"><LockKeyhole size={16} /><span>Checks use the server’s TELEGRAM_PROXY_URL and only run when its host, port, and protocol match this record. Proxy credentials stay in the local server environment; checks do not request login codes.</span></div>
    <div className="toolbar panel-toolbar"><div className="tabs"><button className={filter === 'All' ? 'tab active' : 'tab'} onClick={() => setFilter('All')}>All proxies <span>{proxies.length}</span></button>{(['SOCKS5', 'HTTP', 'HTTPS'] as const).map((protocol) => <button key={protocol} className={filter === protocol ? 'tab active' : 'tab'} onClick={() => setFilter(protocol)}>{protocol}</button>)}</div><label className="button button-secondary file-button"><ArrowDownToLine size={15} /> Import CSV<input type="file" accept=".csv,text/csv" onChange={(event) => { const file = event.target.files?.[0]; if (file) onImport(file); event.currentTarget.value = '' }} /></label></div>
    <div className="panel table-panel"><div className="table-topline"><div><strong>Proxy list</strong><span>{shown.length} configured connection{shown.length === 1 ? '' : 's'}</span></div><div className="filter-button"><Filter size={15} /> Protocol filter</div></div>
      <div className="table-scroll"><table><thead><tr><th>HOST / PORT</th><th>PROTOCOL</th><th>LOCATION</th><th>BOUND ACCOUNT</th><th>STATUS</th><th>ADDED</th><th>ACTIONS</th></tr></thead><tbody>
        {shown.map((proxy) => <tr key={proxy.id}><td><div className="host-cell"><span className="host-icon"><Globe2 size={15} /></span><div><strong>{proxy.host}</strong><span>:{proxy.port}</span></div></div></td><td><span className="protocol-tag">{proxy.protocol}</span></td><td>{proxy.city || '—'}{proxy.country ? `, ${proxy.country}` : ''}</td><td>{proxy.boundAccount || <span className="muted">Unassigned</span>}</td><td><StatusPill status={proxy.status === 'not_checked' ? 'Not checked' : proxy.status === 'available' ? 'Available' : 'Unavailable'} />{proxy.ping !== null && proxy.status === 'available' && <span className="proxy-ping">{proxy.ping} ms</span>}</td><td>{formatDate(proxy.createdAt)}</td><td><div className="proxy-actions"><button className="button button-secondary" disabled={checkingId !== ''} onClick={() => void check(proxy)}>{checkingId === proxy.id ? 'Checking…' : 'Check route'}</button><button className="icon-button danger-hover" aria-label={`Remove proxy ${proxy.host}`} title="Remove proxy" onClick={() => onRemove(proxy)}><Trash2 size={15} /></button></div></td></tr>)}
      </tbody></table></div>
      {!shown.length && <EmptyState icon={Network} title={proxies.length ? 'No matching proxies' : 'No proxies configured'} description={proxies.length ? 'Try another protocol filter.' : 'Add a connection record, or import CSV with host, port, and protocol.'} action={!proxies.length ? 'Add proxy' : undefined} onClick={onAdd} />}
      <TableFooter shown={shown.length} total={proxies.length} label="connections" />
    </div>
  </>
}

function TelegramAccounts({ accounts, onAdd, onImportZip, onRemove, onRefresh, onToast, onSetDailyLimit, onSetBulkDailyLimit }: { accounts: TelegramAccount[]; onAdd: () => void; onImportZip: (phoneNumbers: string[]) => Promise<{ imported: number; skipped: number }>; onRemove: (account: TelegramAccount) => void; onRefresh: () => Promise<void>; onToast: (message: string) => void; onSetDailyLimit: (account: TelegramAccount, limit: number) => Promise<string>; onSetBulkDailyLimit: (accountIds: string[], limit: number) => Promise<string> }) {
  const [query, setQuery] = useState('')
  const [loginAccount, setLoginAccount] = useState<TelegramAccount | null>(null)
  const [loginStep, setLoginStep] = useState<'starting' | 'connect' | 'code' | 'password'>('starting')
  const [deliveryMethod, setDeliveryMethod] = useState('')
  const [loginError, setLoginError] = useState('')
  const [loginBusy, setLoginBusy] = useState(false)
  const [editingLimitId, setEditingLimitId] = useState('')
  const [dailyLimitDraft, setDailyLimitDraft] = useState('')
  const [savingLimitId, setSavingLimitId] = useState('')
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([])
  const [bulkDailyLimitDraft, setBulkDailyLimitDraft] = useState('20')
  const [savingBulkLimit, setSavingBulkLimit] = useState(false)
  const [importingZip, setImportingZip] = useState(false)
  const normalizedQuery = query.trim().toLowerCase()
  const visibleAccounts = accounts.filter((account) =>
    [account.accountName, account.phoneNumber, account.username, account.telegramUserId]
      .join(' ').toLowerCase().includes(normalizedQuery),
  )
  const connected = accounts.filter((account) => account.connectionStatus === 'connected').length
  const needsAuthentication = accounts.filter((account) => account.status === 'authentication_required').length
  const limited = accounts.filter((account) => ['cooldown', 'flooded', 'restricted', 'banned'].includes(account.status)).length
  const disconnected = accounts.filter((account) => account.connectionStatus !== 'connected').length

  async function connectAccount(account: TelegramAccount) {
    setLoginAccount(account)
    setLoginStep('starting')
    setLoginError('')
    setLoginBusy(true)
    try {
      const result = await apiRequest<{ state: 'connected' | 'code_sent'; deliveryMethod?: string }>(
        `/api/telegram-accounts/${account.id}/connect`,
        { method: 'POST' },
      )
      await onRefresh()
      if (result.state === 'connected') {
        setLoginAccount(null)
        onToast(`Connected Telegram account ${account.accountName}`)
      } else {
        setDeliveryMethod(result.deliveryMethod ?? 'Telegram')
        setLoginStep('code')
      }
    } catch (error) {
      setLoginStep('connect')
      setLoginError(errorText(error))
    } finally {
      setLoginBusy(false)
    }
  }

  async function submitLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!loginAccount) return
    setLoginError('')
    setLoginBusy(true)
    const data = new FormData(event.currentTarget)
    const payload = loginStep === 'password'
      ? { password: String(data.get('password') ?? '') }
      : { code: String(data.get('code') ?? '').trim() }
    try {
      const result = await apiRequest<{ state: 'connected' | 'password_required'; username?: string }>(
        `/api/telegram-accounts/${loginAccount.id}/verify`,
        { method: 'POST', body: jsonBody(payload) },
      )
      if (result.state === 'password_required') {
        setLoginStep('password')
        return
      }
      await onRefresh()
      setLoginAccount(null)
      onToast(`Connected Telegram account ${loginAccount.accountName}`)
    } catch (error) {
      setLoginError(errorText(error))
    } finally {
      setLoginBusy(false)
    }
  }

  async function cancelLogin() {
    if (!loginAccount) return
    setLoginBusy(true)
    try {
      await apiRequest<void>(`/api/telegram-accounts/${loginAccount.id}/cancel-login`, { method: 'POST' })
      await onRefresh()
      setLoginAccount(null)
      setLoginError('')
    } catch (error) {
      setLoginError(errorText(error))
    } finally {
      setLoginBusy(false)
    }
  }

  async function disconnectAccount(account: TelegramAccount) {
    if (!window.confirm(`Disconnect Telegram account ${account.accountName}?`)) return
    try {
      await apiRequest<void>(`/api/telegram-accounts/${account.id}/disconnect`, { method: 'POST' })
      await onRefresh()
      onToast(`Disconnected Telegram account ${account.accountName}`)
    } catch (error) {
      onToast(errorText(error))
    }
  }

  async function saveDailyLimit(account: TelegramAccount) {
    const limit = Number(dailyLimitDraft)
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      onToast('Set the account daily limit between 1 and 20 messages.')
      return
    }
    setSavingLimitId(account.id)
    const error = await onSetDailyLimit(account, limit)
    setSavingLimitId('')
    if (!error) setEditingLimitId('')
  }

  async function saveBulkDailyLimit() {
    const limit = Number(bulkDailyLimitDraft)
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      onToast('Set the account daily limit between 1 and 20 messages.')
      return
    }
    setSavingBulkLimit(true)
    const error = await onSetBulkDailyLimit(selectedAccountIds, limit)
    setSavingBulkLimit(false)
    if (!error) setSelectedAccountIds([])
  }

  async function importZip(file: File) {
    setImportingZip(true)
    try {
      const { phoneNumbers, unmatchedEntries } = await extractPhoneNumbersFromZip(file)
      if (!phoneNumbers.length) {
        throw new Error('No international phone numbers were found in the ZIP entry names or account folders.')
      }
      const confirmed = window.confirm(
        `Found ${phoneNumbers.length} unique international phone number(s). Import them as disconnected account records? Only ZIP entry and account folder names are read; session contents are ignored. Each account must be connected using the normal Telegram sign-in flow.`,
      )
      if (!confirmed) return

      const result = await onImportZip(phoneNumbers)
      const unmatchedMessage = unmatchedEntries ? ` Ignored ${unmatchedEntries} file(s) without a phone number in the filename.` : ''
      onToast(`Imported ${result.imported} account(s); skipped ${result.skipped} duplicate(s).${unmatchedMessage}`)
    } catch (error) {
      onToast(errorText(error))
    } finally {
      setImportingZip(false)
    }
  }

  const allVisibleAccountsSelected = visibleAccounts.length > 0
    && visibleAccounts.every((account) => selectedAccountIds.includes(account.id))
  function toggleVisibleAccounts(checked: boolean) {
    const visibleIds = new Set(visibleAccounts.map((account) => account.id))
    setSelectedAccountIds((current) => checked
      ? [...new Set([...current, ...visibleIds])]
      : current.filter((id) => !visibleIds.has(id)))
  }

  return <>
    <PageTitle eyebrow="CONNECTIONS" title="Telegram Accounts" description="Manage account records and review their connection status." action={<div className="row-actions"><label className="button button-secondary file-button"><ArrowDownToLine size={15} />{importingZip ? 'Reading ZIP…' : 'Import ZIP'}<input type="file" accept=".zip,application/zip" disabled={importingZip} onChange={(event) => { const file = event.target.files?.[0]; event.currentTarget.value = ''; if (file) void importZip(file) }} /></label><button className="button button-primary" onClick={onAdd}><Plus size={16} /> Add Account</button></div>} />
    <div className="notice"><LockKeyhole size={16} /><span>ZIP import reads phone numbers from entry names and numeric top-level account folders; session contents are ignored. Imported accounts must be connected through the normal Telegram sign-in flow. Login codes and two-step passwords are never stored.</span></div>
    <div className="account-stats">
      <div><span>Total accounts</span><strong>{accounts.length}</strong></div>
      <div><span>Connected</span><strong className="green-text">{connected}</strong></div>
      <div><span>Needs authentication</span><strong className="blue-text">{needsAuthentication}</strong></div>
      <div><span>Limited / restricted</span><strong className="red-text">{limited}</strong></div>
      <div><span>Disconnected</span><strong className="muted-value">{disconnected}</strong></div>
    </div>
    <section className="panel table-panel">
      <div className="account-toolbar">
        <label className="search-field"><Search size={15} /><input aria-label="Search Telegram accounts" placeholder="Search by phone, name, username, or ID..." value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <span>{visibleAccounts.length} of {accounts.length} accounts</span>
      </div>
      {selectedAccountIds.length > 0 && <div className="bulk-action-bar">
        <span>{selectedAccountIds.length} account{selectedAccountIds.length === 1 ? '' : 's'} selected</span>
        <label>Set daily limit<input aria-label="Bulk daily message limit" type="number" min="1" max="20" step="1" value={bulkDailyLimitDraft} onChange={(event) => setBulkDailyLimitDraft(event.target.value)} /></label>
        <button className="button button-primary" onClick={() => void saveBulkDailyLimit()} disabled={savingBulkLimit}>{savingBulkLimit ? 'Saving…' : 'Apply to selected'}</button>
        <button className="small-action subtle" onClick={() => setSelectedAccountIds([])} disabled={savingBulkLimit}>Clear</button>
      </div>}
      <div className="table-scroll"><table><thead><tr><th><input className="selection-checkbox" type="checkbox" aria-label="Select all visible Telegram accounts" checked={allVisibleAccountsSelected} onChange={(event) => toggleVisibleAccounts(event.target.checked)} /></th><th>ACCOUNT</th><th>PHONE</th><th>STATUS</th><th>CONNECTION</th><th>SENT TODAY</th><th>DAILY LIMIT</th><th>TOTAL SENT</th><th /></tr></thead><tbody>
        {visibleAccounts.map((account) => <tr key={account.id}>
          <td><input className="selection-checkbox" type="checkbox" aria-label={`Select Telegram account ${account.accountName}`} checked={selectedAccountIds.includes(account.id)} onChange={(event) => setSelectedAccountIds((current) => event.target.checked ? [...current, account.id] : current.filter((id) => id !== account.id))} /></td>
          <td><div className="recipient-cell"><div className="recipient-avatar"><Bot size={14} /></div><div><strong>{account.accountName}</strong><span>{account.username ? `@${account.username}` : account.telegramUserId || 'No Telegram profile linked'}</span></div></div></td>
          <td>{account.phoneNumber}</td>
          <td><StatusPill status={account.status.replace(/_/g, ' ')} /></td>
          <td><StatusPill status={account.connectionStatus} /></td>
          <td>{account.messagesSentToday}</td>
          <td>{editingLimitId === account.id
            ? <form className="daily-limit-editor" onSubmit={(event) => { event.preventDefault(); void saveDailyLimit(account) }}>
              <input aria-label={`Daily message limit for ${account.accountName}`} type="number" min="1" max="20" step="1" value={dailyLimitDraft} onChange={(event) => setDailyLimitDraft(event.target.value)} />
              <button className="icon-button" type="submit" aria-label="Save daily limit" disabled={savingLimitId === account.id}><Check size={14} /></button>
              <button className="icon-button" type="button" aria-label="Cancel daily limit edit" onClick={() => setEditingLimitId('')} disabled={savingLimitId === account.id}><X size={14} /></button>
            </form>
            : <div className="daily-limit-value"><span>{account.dailyMessageLimit || 20}</span><button className="icon-button" type="button" aria-label={`Change daily limit for ${account.accountName}`} title="Change daily limit" onClick={() => { setEditingLimitId(account.id); setDailyLimitDraft(String(account.dailyMessageLimit || 20)) }}><Settings size={13} /></button></div>}</td>
          <td>{account.totalMessagesSent}</td>
          <td><div className="row-actions">{account.connectionStatus === 'connected' ? <button className="small-action subtle" onClick={() => void disconnectAccount(account)}>Disconnect</button> : <button className="small-action subtle" onClick={() => void connectAccount(account)}>Connect</button>}<button className="icon-button danger-hover" aria-label={`Remove Telegram account ${account.accountName}`} title="Remove account record" onClick={() => onRemove(account)}><Trash2 size={15} /></button></div></td>
        </tr>)}
      </tbody></table></div>
      {!visibleAccounts.length && <EmptyState icon={Bot} title={query ? 'No accounts found' : 'No Telegram accounts yet'} description={query ? 'Try another search.' : 'Add an account record, then connect it using your Telegram API credentials.'} action={!query ? 'Add Account' : undefined} onClick={onAdd} />}
    </section>
    {loginAccount && <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) void cancelLogin() }}><section className="dialog" role="dialog" aria-modal="true" aria-labelledby="telegram-login-title">
      <div className="dialog-heading"><div><h2 id="telegram-login-title">Connect {loginAccount.accountName}</h2><p>{loginAccount.phoneNumber}</p></div><button className="icon-button" aria-label="Close dialog" onClick={() => void cancelLogin()} disabled={loginBusy}><X size={18} /></button></div>
      <form onSubmit={(event) => void submitLogin(event)}>
        {loginStep === 'starting' && <p className="account-login-copy">Checking the saved Telegram session or requesting a login code…</p>}
        {loginStep === 'connect' && <div className="account-login-copy"><p>Could not start the Telegram connection.</p>{loginError && <div className="form-error"><AlertTriangle size={15} />{loginError}</div>}</div>}
        {loginStep === 'code' && <div className="form-grid"><p className="account-login-copy">Telegram sent a code via {deliveryMethod}. Codes may arrive in the Telegram app on an already signed-in device.</p><label className="field full">Telegram login code<input name="code" inputMode="numeric" autoComplete="one-time-code" maxLength={16} required autoFocus /></label>{loginError && <div className="form-error full"><AlertTriangle size={15} />{loginError}</div>}</div>}
        {loginStep === 'password' && <div className="form-grid"><p className="account-login-copy">This account has Telegram two-step verification enabled. Enter its password to finish signing in.</p><label className="field full">Two-step verification password<input name="password" type="password" autoComplete="current-password" maxLength={200} required autoFocus /></label>{loginError && <div className="form-error full"><AlertTriangle size={15} />{loginError}</div>}</div>}
        <div className="dialog-actions"><button type="button" className="button button-secondary" onClick={() => void cancelLogin()} disabled={loginBusy}>Cancel</button>{loginStep === 'connect' && <button type="button" className="button button-primary" onClick={() => void connectAccount(loginAccount)} disabled={loginBusy}>{loginBusy ? 'Connecting…' : 'Retry'}</button>}{(loginStep === 'code' || loginStep === 'password') && <button type="submit" className="button button-primary" disabled={loginBusy}>{loginBusy ? 'Verifying…' : loginStep === 'password' ? 'Verify password' : 'Verify code'}</button>}</div>
      </form>
    </section></div>}
  </>
}

function Recipients({ recipients, total, eligible, query, setQuery, onAdd, onImport, onExport, onRemove, onBulkRemove, onConsentChange }: { recipients: Recipient[]; total: number; eligible: number; query: string; setQuery: (value: string) => void; onAdd: () => void; onImport: (file: File) => void; onExport: () => void; onRemove: (recipient: Recipient) => void; onBulkRemove: (ids: string[]) => Promise<string>; onConsentChange: (recipient: Recipient, consent: boolean) => void }) {
  const [selectedRecipientIds, setSelectedRecipientIds] = useState<string[]>([])
  const [removingSelected, setRemovingSelected] = useState(false)
  const allVisibleRecipientsSelected = recipients.length > 0
    && recipients.every((recipient) => selectedRecipientIds.includes(recipient.id))

  function toggleVisibleRecipients(checked: boolean) {
    const visibleIds = new Set(recipients.map((recipient) => recipient.id))
    setSelectedRecipientIds((current) => checked
      ? [...new Set([...current, ...visibleIds])]
      : current.filter((id) => !visibleIds.has(id)))
  }

  async function removeSelectedRecipients() {
    if (!window.confirm(`Remove ${selectedRecipientIds.length} selected recipients? Their phone and Telegram identifiers will be suppressed from future campaigns.`)) return
    setRemovingSelected(true)
    const error = await onBulkRemove(selectedRecipientIds)
    setRemovingSelected(false)
    if (!error) setSelectedRecipientIds([])
  }

  return <>
    <PageTitle eyebrow="AUDIENCE" title="Recipients" description="Add a name and phone number, then record verified opt-in separately." action={<button className="button button-primary" onClick={onAdd}><Plus size={16} /> Add recipient</button>} />
    <div className="mini-stats"><div><span>Total recipients</span><strong>{total}</strong></div><div><span>Eligible for plans</span><strong className="green-text">{eligible}</strong></div><div><span>Not eligible / suppressed</span><strong className="muted-value">{total - eligible}</strong></div></div>
    <div className="panel table-panel">
      <div className="list-toolbar"><div className="search-field"><Search size={16} /><input id="recipient-search" placeholder="Search recipients..." value={query} onChange={(event) => setQuery(event.target.value)} /><kbd>⌘ K</kbd></div><div className="toolbar-actions"><label className="button button-secondary file-button"><ArrowDownToLine size={15} /> Import CSV<input type="file" accept=".csv,text/csv" onChange={(event) => { const file = event.target.files?.[0]; if (file) onImport(file); event.currentTarget.value = '' }} /></label><button className="button button-secondary" onClick={onExport}><ArrowUpRight size={15} /> Export</button></div></div>
      {selectedRecipientIds.length > 0 && <div className="bulk-action-bar">
        <span>{selectedRecipientIds.length} recipient{selectedRecipientIds.length === 1 ? '' : 's'} selected</span>
        <button className="button button-danger" onClick={() => void removeSelectedRecipients()} disabled={removingSelected}>{removingSelected ? 'Removing…' : 'Remove selected'}</button>
        <button className="small-action subtle" onClick={() => setSelectedRecipientIds([])} disabled={removingSelected}>Clear</button>
      </div>}
      <div className="table-scroll"><table><thead><tr><th><input className="selection-checkbox" type="checkbox" aria-label="Select all visible recipients" checked={allVisibleRecipientsSelected} onChange={(event) => toggleVisibleRecipients(event.target.checked)} /></th><th>NAME</th><th>PHONE NUMBER</th><th>CONSENT</th><th>DATE ADDED</th><th /></tr></thead><tbody>
        {recipients.map((recipient) => <tr key={recipient.id}><td><input className="selection-checkbox" type="checkbox" aria-label={`Select recipient ${recipient.name}`} checked={selectedRecipientIds.includes(recipient.id)} onChange={(event) => setSelectedRecipientIds((current) => event.target.checked ? [...current, recipient.id] : current.filter((id) => id !== recipient.id))} /></td><td><div className="recipient-cell"><div className="recipient-avatar">{recipient.name.slice(0, 1).toUpperCase()}</div><div><strong>{recipient.name}</strong><span>Contact</span></div></div></td><td>{recipient.phoneNumber}</td><td><div className="consent-cell"><StatusPill status={recipient.consent ? 'Opted in' : 'No consent'} /><button className="consent-action" onClick={() => onConsentChange(recipient, !recipient.consent)}>{recipient.consent ? 'Revoke' : 'Record opt-in'}</button></div></td><td>{formatDate(recipient.addedAt)}</td><td><button className="icon-button danger-hover" aria-label={`Remove ${recipient.name}`} title="Remove recipient" onClick={() => onRemove(recipient)}><Trash2 size={15} /></button></td></tr>)}
      </tbody></table></div>
      {!recipients.length && <EmptyState icon={ContactRound} title={query ? 'No recipients found' : 'Your audience starts here'} description={query ? 'Try another search.' : 'Add a recipient or import a CSV with name and phone_number columns.'} action={!query ? 'Add recipient' : undefined} onClick={onAdd} />}
      <TableFooter shown={recipients.length} total={total} label="recipients" />
    </div>
    <p className="helper-text"><ShieldCheck size={14} /> New contacts cannot receive campaigns until you record verified opt-in. Consent withdrawals are suppressed by phone number.</p>
  </>
}

function Campaigns({ campaigns, recipients, accounts, onAdd, onUpdate, onDelete }: { campaigns: Campaign[]; recipients: Recipient[]; accounts: TelegramAccount[]; onAdd: () => void; onUpdate: (campaign: Campaign, status: Campaign['status']) => void; onDelete: (campaign: Campaign) => void }) {
  const eligible = recipients.filter((recipient) => recipient.consent && recipient.phoneNumber)
  const sendAccounts = accounts.filter((account) => account.hasSession && account.status === 'active' && account.connectionStatus === 'connected')
  return <>
    <PageTitle eyebrow="MESSAGING WORKSPACE" title="Campaigns" description="Schedule Telegram messages for a selected, opted-in audience." action={<button className="button button-primary" onClick={onAdd} disabled={!eligible.length || !sendAccounts.length}><Plus size={16} /> Schedule campaign</button>} />
    <div className="notice"><ShieldCheck size={16} /><span>Only selected contacts with current opt-in and no suppression are sent. Telegram must resolve each phone number to a reachable account. Sending is limited to 20 messages per account per day (or the account’s lower configured limit); remaining contacts continue on later days.</span></div>
    {!sendAccounts.length && <div className="notice"><Bot size={16} /><span>Connect at least one Telegram account before scheduling a campaign.</span></div>}
    <div className="mini-stats"><div><span>All campaigns</span><strong>{campaigns.length}</strong></div><div><span>Scheduled</span><strong className="blue-text">{campaigns.filter((campaign) => ['Scheduled', 'Running', 'Paused'].includes(campaign.status)).length}</strong></div><div><span>Eligible recipients</span><strong className="green-text">{eligible.length}</strong></div></div>
    <div className="panel table-panel"><div className="table-topline"><div><strong>Scheduled campaigns</strong><span>Messages are sent automatically at the selected time. Pause or cancel before delivery if needed.</span></div><div className="filter-button"><SlidersHorizontal size={15} /> Delivery queue</div></div>
      <div className="table-scroll"><table><thead><tr><th>CAMPAIGN</th><th>SENT / FAILED</th><th>SCHEDULE</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>
        {campaigns.map((campaign) => {
          const retryableCancelled = campaign.status === 'Cancelled'
            && campaign.failedCount > 0
            && campaign.lastFailure.startsWith('Reconnect the selected Telegram account')
            && campaign.lastFailure.includes('No message was sent.')
          return <tr key={campaign.id}><td><div className="campaign-name"><span className="campaign-symbol"><Send size={15} /></span><div><strong>{campaign.name}</strong><span>{campaign.lastFailure || campaign.description || `${campaign.recipientCount} selected recipient(s)`}</span></div></div></td><td>{campaign.sentCount} / {campaign.failedCount} of {campaign.recipientCount}</td><td>{formatDateTime(campaign.schedule)}</td><td><StatusPill status={campaign.reviewRequired && ['Scheduled', 'Running', 'Paused'].includes(campaign.status) ? 'Review consent' : campaign.status} /></td><td><div className="row-actions">{['Scheduled', 'Running'].includes(campaign.status) && <button className="small-action subtle" onClick={() => onUpdate(campaign, 'Paused')}>Pause</button>}{campaign.status === 'Paused' && <button className="small-action subtle" onClick={() => onUpdate(campaign, 'Scheduled')}>Resume</button>}{retryableCancelled && <button className="small-action subtle" onClick={() => onUpdate(campaign, 'Scheduled')}>Retry unsent</button>}{['Scheduled', 'Running', 'Paused'].includes(campaign.status) && <button className="small-action subtle" onClick={() => onUpdate(campaign, 'Cancelled')}>Cancel</button>}<button className="icon-button danger-hover" aria-label={`Delete ${campaign.name}`} title="Delete campaign" onClick={() => onDelete(campaign)}><Trash2 size={14} /></button></div></td></tr>
        })}
      </tbody></table></div>
      {!campaigns.length && <EmptyState icon={Send} title="No campaigns yet" description="Select opted-in recipients, write a message, choose a Telegram account, and schedule delivery." action="Schedule campaign" onClick={onAdd} />}
      <TableFooter shown={campaigns.length} total={campaigns.length} label="campaigns" />
    </div>
  </>
}

function ActivityPage({ activity }: { activity: ActivityItem[] }) {
  return <><PageTitle eyebrow="AUDIT TRAIL" title="Activity history" description="Database-backed administrative activity." /><div className="panel activity-page">{activity.length ? activity.map((item) => <ActivityRow key={item.id} item={item} />) : <EmptyState icon={Activity} title="No activity recorded yet" description="Workspace changes will appear here." />}</div></>
}

function SettingsPage({ onExport }: { onExport: () => void }) {
  return <><PageTitle eyebrow="WORKSPACE PREFERENCES" title="Settings" description="Export an auditable copy of the local SQLite workspace." /><section className="panel settings-card"><div className="panel-heading"><div><h2>Database-backed workspace</h2><p>Data is persisted by the TeleCRM API.</p></div><LockKeyhole size={18} className="panel-heading-icon" /></div><p className="settings-description">Sessions use an HTTP-only cookie. Telegram session and proxy credentials are not exposed by this frontend.</p><div className="settings-actions"><button className="button button-secondary" onClick={onExport}><ArrowDownToLine size={15} /> Export workspace data</button></div></section></>
}

function ComingSoon({ screen }: { screen: Screen }) {
  return <><PageTitle eyebrow="WORKSPACE MODULE" title={screen} description="This module requires its server integration before it can be used." /><div className="panel coming-soon"><div className="coming-icon"><Building2 size={23} /></div><h2>{screen} is not operational yet</h2><p>It is intentionally unavailable rather than showing simulated data or buttons that do not work.</p><div className="coming-meta"><span><Check size={14} /> Database foundation ready</span><span><Clock3 size={14} /> Integration required</span></div></div></>
}

function PageTitle({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{action}</div>
}

function EmptyState({ icon: Icon, title, description, action, onClick }: { icon: LucideIcon; title: string; description: string; action?: string; onClick?: () => void }) {
  return <div className="empty-state"><div className="empty-icon"><Icon size={19} /></div><strong>{title}</strong><p>{description}</p>{action && onClick && <button className="button button-secondary" onClick={onClick}><Plus size={15} /> {action}</button>}</div>
}

function StatusPill({ status }: { status: string }) {
  const key = status.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '')
  return <span className={`status-pill status-${key}`}><i />{status}</span>
}

function ActivityRow({ item }: { item: ActivityItem }) {
  return <div className="activity-item"><div className="activity-marker"><Activity size={14} /></div><div><strong>{item.message}</strong><span>{new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(item.createdAt))}</span></div></div>
}

function TableFooter({ shown, total, label }: { shown: number; total: number; label: string }) {
  return <div className="table-footer"><span>Showing {shown} of {total} {label}</span><div><button className="pagination-button" disabled aria-label="Previous page"><ChevronLeft size={15} /></button><button className="pagination-button" disabled aria-label="Next page"><ChevronRight size={15} /></button></div></div>
}

function FormDialog({ type, onClose, onProxy, onTelegramAccount, onRecipient, onCampaign, recipients, accounts }: { type: Exclude<Dialog, null>; onClose: () => void; onProxy: (value: ProxyInput) => Promise<string>; onTelegramAccount: (value: TelegramAccountInput) => Promise<string>; onRecipient: (value: RecipientInput) => Promise<string>; onCampaign: (value: CampaignInput) => Promise<string>; recipients: Recipient[]; accounts: TelegramAccount[] }) {
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [selectedRecipientIds, setSelectedRecipientIds] = useState<string[]>([])
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([])
  const [templates, setTemplates] = useState<MessageTemplate[]>([])
  const [templateLoadError, setTemplateLoadError] = useState('')
  const [messageMode, setMessageMode] = useState<'custom' | 'template'>('custom')
  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const [customMessage, setCustomMessage] = useState('')
  const eligibleRecipients = recipients.filter((recipient) => recipient.consent && recipient.phoneNumber)
  const sendAccounts = accounts.filter((account) => account.hasSession && account.status === 'active' && account.connectionStatus === 'connected')
  const selectedTemplate = templates.find((template) => template.id === selectedTemplateId)
  const activeCampaignMessage = messageMode === 'template' ? selectedTemplate?.body ?? '' : customMessage
  const campaignLinkRequired = type === 'campaign' && /\{\{\s*link\s*\}\}/i.test(activeCampaignMessage)
  useEffect(() => {
    if (type !== 'campaign') return
    let active = true
    apiRequest<MessageTemplate[]>('/api/message-templates')
      .then((data) => { if (active) setTemplates(data) })
      .catch((cause: unknown) => { if (active) setTemplateLoadError(errorText(cause)) })
    return () => { active = false }
  }, [type])
  const title = { proxy: 'Add proxy connection', telegramAccount: 'Add Telegram account', recipient: 'Add recipient', campaign: 'Schedule Telegram campaign' }[type]
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    const data = new FormData(event.currentTarget)
    const value = (key: string) => String(data.get(key) ?? '').trim()
    if (type === 'proxy') {
      const port = Number(value('port'))
      if (!Number.isInteger(port) || port < 1 || port > 65535) { setError('Enter a port between 1 and 65535.'); return }
      setSaving(true)
      const result = await onProxy({ host: value('host'), port, protocol: value('protocol') as ProxyInput['protocol'], country: value('country'), city: value('city') })
      setSaving(false)
      if (result) { setError(result); return }
    } else if (type === 'telegramAccount') {
      const accountName = value('accountName')
      const phoneNumber = value('phoneNumber')
      if (!accountName) { setError('Account name is required.'); return }
      if (!/^\+[1-9]\d{6,14}$/.test(phoneNumber)) { setError('Use an international phone number such as +15551234567.'); return }
      setSaving(true)
      const result = await onTelegramAccount({ accountName, phoneNumber })
      setSaving(false)
      if (result) { setError(result); return }
    } else if (type === 'recipient') {
      const name = value('name')
      const phoneNumber = value('phoneNumber')
      if (!name) { setError('Name is required.'); return }
      if (!/^\+[1-9]\d{6,14}$/.test(phoneNumber)) { setError('Use an international phone number such as +15551234567.'); return }
      setSaving(true)
      const result = await onRecipient({ name, phoneNumber })
      setSaving(false)
      if (result) { setError(result); return }
    } else {
      const name = value('name')
      const message = messageMode === 'template' ? selectedTemplate?.body ?? '' : value('message')
      const link = value('link')
      if (!name) { setError('Campaign name is required.'); return }
      if (!selectedAccountIds.length) { setError('Choose at least one authenticated Telegram account.'); return }
      if (!selectedRecipientIds.length) { setError('Select at least one eligible recipient.'); return }
      if (messageMode === 'template' && !selectedTemplate) { setError('Choose a saved message template.'); return }
      if (!message) { setError('Enter the campaign message.'); return }
      if (message.length > 4096) { setError('Telegram campaign messages must be 4096 characters or fewer.'); return }
      const scheduleAt = new Date(value('scheduleAt'))
      if (!Number.isFinite(scheduleAt.getTime()) || scheduleAt.getTime() <= Date.now()) {
        setError('Choose a future schedule time.')
        return
      }
      if (!window.confirm(`Schedule "${name}" to send to ${selectedRecipientIds.length} opted-in recipient(s) across ${selectedAccountIds.length} Telegram account(s) at ${formatDateTime(scheduleAt.toISOString())}? Recipients will be distributed evenly. Each account's daily limit will be enforced, and failed account connections will not stop delivery through the other selected accounts.`)) return
      setSaving(true)
      const result = await onCampaign({
        name,
        description: value('description'),
        message,
        link,
        recipientIds: selectedRecipientIds,
        accountIds: selectedAccountIds,
        scheduleAt: scheduleAt.toISOString(),
      })
      setSaving(false)
      if (result) { setError(result); return }
    }
    onClose()
  }
  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><section className="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
    <div className="dialog-heading"><div><h2 id="dialog-title">{title}</h2><p>{type === 'campaign' ? 'Delivery begins automatically at the scheduled time.' : 'Saved in the local SQLite workspace.'}</p></div><button className="icon-button" aria-label="Close dialog" onClick={onClose}><X size={18} /></button></div>
    <form onSubmit={(event) => void submit(event)}>
      {type === 'proxy' && <div className="form-grid"><label className="field full">Host or IP address<input name="host" required maxLength={255} placeholder="proxy.example.com" autoFocus /></label><label className="field">Port<input name="port" type="number" min="1" max="65535" required placeholder="1080" /></label><label className="field">Protocol<select name="protocol" defaultValue="SOCKS5"><option>SOCKS5</option><option>HTTP</option><option>HTTPS</option></select></label><label className="field">City<input name="city" maxLength={100} placeholder="Optional" /></label><label className="field">Country<input name="country" maxLength={100} placeholder="Optional" /></label></div>}
      {type === 'telegramAccount' && <div className="form-grid"><label className="field full">Account name<input name="accountName" required maxLength={120} placeholder="e.g. Test account" autoFocus /></label><label className="field full">Phone number<input name="phoneNumber" type="tel" required maxLength={16} placeholder="+15551234567" /><small>Use international format. After saving, choose Connect to request a Telegram login code.</small></label></div>}
      {type === 'recipient' && <div className="form-grid"><label className="field full">Name<input name="name" required maxLength={120} placeholder="Recipient name" autoFocus /></label><label className="field full">Phone number<input name="phoneNumber" type="tel" required maxLength={20} placeholder="+15551234567" /><small>Use international format. New contacts are not eligible for campaigns until opt-in is recorded separately.</small></label></div>}
      {type === 'campaign' && <div className="form-grid">
        <label className="field full">Campaign name<input name="name" required maxLength={200} placeholder="e.g. Product update" autoFocus /></label>
        <label className="field full">Message source<select value={messageMode} onChange={(event) => setMessageMode(event.target.value as 'custom' | 'template')}><option value="custom">Custom message</option><option value="template" disabled={!templates.some((template) => template.body.length <= 4096)}>Saved template</option></select>{templateLoadError && <small>Could not load templates: {templateLoadError}</small>}</label>
        {messageMode === 'template' && <label className="field full">Choose template<select value={selectedTemplateId} onChange={(event) => setSelectedTemplateId(event.target.value)} required><option value="" disabled>Select a saved template</option>{templates.map((template) => <option value={template.id} key={template.id} disabled={template.body.length > 4096}>{template.name}{template.category ? ` · ${template.category}` : ''}{template.body.length > 4096 ? ' · too long for Telegram' : ''}</option>)}</select>{!templates.length && <small>No saved templates yet. Create one in Message Templates or use a custom message.</small>}</label>}
        <label className="field full">Message<textarea name="message" rows={5} maxLength={4096} required={messageMode === 'custom'} readOnly={messageMode === 'template'} value={messageMode === 'template' ? selectedTemplate?.body ?? '' : customMessage} onChange={(event) => setCustomMessage(event.target.value)} placeholder={messageMode === 'template' ? 'Choose a saved template to preview its message.' : 'Write the Telegram message to send.'} />{messageMode === 'template' && <small>The selected template text is copied into this campaign. Later template edits will not change scheduled campaigns.</small>}<small>Spintax: {'{Hi|Hello|Hey}'} picks one option per message. Variables: {'{{name}}'} is the recipient name; {'{{link}}'} is the campaign URL.</small></label>
        <label className="field full">Campaign URL for {'{{link}}'}<input name="link" type="url" maxLength={2048} required={campaignLinkRequired} placeholder="https://example.com/offer" /><small>Required only when the message uses {'{{link}}'}.</small></label>
        <div className="field full">
          <span className="field-label">Telegram accounts ({selectedAccountIds.length} selected)</span>
          <div className="recipient-picker-actions">
            <button type="button" className="small-action subtle" onClick={() => setSelectedAccountIds(sendAccounts.map((account) => account.id))} disabled={!sendAccounts.length}>Select all connected</button>
            <button type="button" className="small-action subtle" onClick={() => setSelectedAccountIds([])}>Clear</button>
          </div>
          <div className="recipient-picker telegram-account-picker">
            {sendAccounts.map((account) => <label className="recipient-picker-item" key={account.id}>
              <input type="checkbox" checked={selectedAccountIds.includes(account.id)} onChange={(event) => setSelectedAccountIds((current) => event.target.checked ? [...current, account.id] : current.filter((id) => id !== account.id))} />
              <span><strong>{account.accountName}</strong><small>{account.phoneNumber} · limit {account.dailyMessageLimit || 20}/day</small></span>
            </label>)}
          </div>
          {!sendAccounts.length && <small>No connected, authenticated Telegram accounts are available.</small>}
          <small>Recipients are distributed evenly. Each account respects its configured limit (maximum 20/day); unprocessed messages continue on later days.</small>
        </div>
        <div className="field full"><span className="field-label">Selected recipients ({selectedRecipientIds.length}/{eligibleRecipients.length})</span><div className="recipient-picker-actions"><button type="button" className="small-action subtle" onClick={() => setSelectedRecipientIds(eligibleRecipients.map((recipient) => recipient.id))}>Select all eligible</button><button type="button" className="small-action subtle" onClick={() => setSelectedRecipientIds([])}>Clear</button></div>
          <div className="recipient-picker">{eligibleRecipients.map((recipient) => <label className="recipient-picker-item" key={recipient.id}><input type="checkbox" checked={selectedRecipientIds.includes(recipient.id)} onChange={(event) => setSelectedRecipientIds((current) => event.target.checked ? [...current, recipient.id] : current.filter((id) => id !== recipient.id))} /><span><strong>{recipient.name}</strong><small>{recipient.phoneNumber}</small></span></label>)}</div>
          {!eligibleRecipients.length && <small>No recipients currently have recorded consent and an international phone number.</small>}
        </div>
        <label className="field full">Schedule date and time<input name="scheduleAt" type="datetime-local" required min={localScheduleMinimum()} /><small>Times use your browser’s local time. Messages are sent at a maximum of 20 per account per day.</small></label>
      </div>}
      {error && <div className="form-error"><AlertTriangle size={15} />{error}</div>}
      <div className="dialog-actions"><button type="button" className="button button-secondary" onClick={onClose} disabled={saving}>Cancel</button><button type="submit" className="button button-primary" disabled={saving}>{saving ? 'Saving…' : type === 'proxy' ? 'Add connection' : type === 'telegramAccount' ? 'Add account' : type === 'recipient' ? 'Save recipient' : 'Schedule campaign'}</button></div>
    </form>
  </section></div>
}

function LoginPage({ onSubmit, onRetry }: { onSubmit: (email: string, password: string) => Promise<void>; onRetry: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setBusy(true)
    const data = new FormData(event.currentTarget)
    try {
      await onSubmit(String(data.get('email') ?? ''), String(data.get('password') ?? ''))
    } catch (issue) {
      setError(errorText(issue))
    } finally {
      setBusy(false)
    }
  }
  return <div className="auth-page"><section className="auth-card"><div className="brand-mark"><Send size={17} fill="currentColor" /></div><span className="brand-name">tele<span>crm</span></span><h1>Sign in</h1><p>Use your TeleCRM workspace account.</p><form onSubmit={(event) => void submit(event)}><label className="field">Email<input name="email" type="email" autoComplete="username" required autoFocus /></label><label className="field">Password<input name="password" type="password" autoComplete="current-password" required /></label>{error && <div className="form-error"><AlertTriangle size={15} />{error}</div>}<button className="button button-primary" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button></form><button className="auth-retry" onClick={onRetry}>Retry connection</button></section></div>
}

function AuthMessage({ title, description, action, onAction }: { title: string; description: string; action?: string; onAction?: () => void }) {
  return <div className="auth-page"><section className="auth-card"><div className="brand-mark"><Send size={17} fill="currentColor" /></div><span className="brand-name">tele<span>crm</span></span><h1>{title}</h1><p>{description}</p>{action && onAction && <button className="button button-primary" onClick={onAction}>{action}</button>}</section></div>
}

function csvCell(value: string) {
  return `"${value.replace(/"/g, '""')}"`
}

function downloadFile(filename: string, content: string, mimeType: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default App
