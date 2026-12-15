CREATE TABLE roles (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE permissions (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE role_permissions (
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
    PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE users (
    id TEXT PRIMARY KEY NOT NULL,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'locked')),
    last_login_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);
CREATE UNIQUE INDEX users_email_unique ON users (lower(email)) WHERE deleted_at IS NULL;

CREATE TABLE user_roles (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, role_id)
);

CREATE TABLE auth_sessions (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash BLOB NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX auth_sessions_user_active_idx ON auth_sessions (user_id, expires_at) WHERE revoked_at IS NULL;

CREATE TABLE telegram_accounts (
    id TEXT PRIMARY KEY NOT NULL,
    account_name TEXT NOT NULL,
    phone_number TEXT,
    telegram_user_id TEXT UNIQUE,
    username TEXT,
    status TEXT NOT NULL DEFAULT 'authentication_required'
        CHECK (status IN ('active', 'inactive', 'connecting', 'authentication_required', 'cooldown', 'restricted', 'flooded', 'banned', 'disconnected')),
    connection_status TEXT NOT NULL DEFAULT 'disconnected'
        CHECK (connection_status IN ('connected', 'disconnected', 'error')),
    daily_message_limit INTEGER NOT NULL DEFAULT 0 CHECK (daily_message_limit >= 0),
    messages_sent_today INTEGER NOT NULL DEFAULT 0 CHECK (messages_sent_today >= 0),
    total_messages_sent BIGINT NOT NULL DEFAULT 0 CHECK (total_messages_sent >= 0),
    last_activity_at TEXT,
    cooldown_until TEXT,
    health_score SMALLINT CHECK (health_score BETWEEN 0 AND 100),
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);
CREATE INDEX telegram_accounts_status_idx ON telegram_accounts (status, connection_status) WHERE deleted_at IS NULL;

CREATE TABLE telegram_account_sessions (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL UNIQUE REFERENCES telegram_accounts(id) ON DELETE CASCADE,
    encrypted_session BLOB NOT NULL,
    encryption_key_version TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE account_health_logs (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES telegram_accounts(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    health_score SMALLINT CHECK (health_score BETWEEN 0 AND 100),
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX account_health_logs_account_created_idx ON account_health_logs (account_id, created_at DESC);

CREATE TABLE account_connection_logs (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES telegram_accounts(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'blocked')),
    message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX account_connection_logs_account_created_idx ON account_connection_logs (account_id, created_at DESC);

CREATE TABLE proxies (
    id TEXT PRIMARY KEY NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
    protocol TEXT NOT NULL CHECK (protocol IN ('SOCKS5', 'HTTP', 'HTTPS')),
    country TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    encrypted_credentials BLOB,
    encryption_key_version TEXT,
    status TEXT NOT NULL DEFAULT 'not_checked' CHECK (status IN ('not_checked', 'available', 'unavailable')),
    ping_ms INTEGER CHECK (ping_ms >= 0),
    last_checked_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);
CREATE UNIQUE INDEX proxies_endpoint_unique ON proxies (lower(host), port, protocol) WHERE deleted_at IS NULL;
CREATE INDEX proxies_status_idx ON proxies (status) WHERE deleted_at IS NULL;

CREATE TABLE account_proxy_bindings (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES telegram_accounts(id) ON DELETE CASCADE,
    proxy_id TEXT NOT NULL REFERENCES proxies(id) ON DELETE RESTRICT,
    bound_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    unbound_at TEXT,
    CHECK (unbound_at IS NULL OR unbound_at >= bound_at)
);
CREATE UNIQUE INDEX account_proxy_binding_active_account_idx ON account_proxy_bindings (account_id) WHERE unbound_at IS NULL;
CREATE INDEX account_proxy_binding_proxy_active_idx ON account_proxy_bindings (proxy_id) WHERE unbound_at IS NULL;

CREATE TABLE recipients (
    id TEXT PRIMARY KEY NOT NULL,
    first_name TEXT NOT NULL DEFAULT '',
    last_name TEXT NOT NULL DEFAULT '',
    telegram_username TEXT,
    telegram_user_id TEXT,
    phone_number TEXT,
    country TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    last_contacted_at TEXT,
    unsubscribed_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);
CREATE UNIQUE INDEX recipients_username_unique ON recipients (lower(telegram_username)) WHERE telegram_username IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX recipients_telegram_id_unique ON recipients (telegram_user_id) WHERE telegram_user_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX recipients_country_city_idx ON recipients (country, city) WHERE deleted_at IS NULL;
CREATE INDEX recipients_created_at_idx ON recipients (created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE tags (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE recipient_tags (
    recipient_id TEXT NOT NULL REFERENCES recipients(id) ON DELETE CASCADE,
    tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (recipient_id, tag_id)
);

CREATE TABLE recipient_consent_records (
    id TEXT PRIMARY KEY NOT NULL,
    recipient_id TEXT NOT NULL REFERENCES recipients(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('granted', 'withdrawn', 'denied')),
    source TEXT NOT NULL,
    evidence_reference TEXT NOT NULL DEFAULT '',
    recorded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX recipient_consent_latest_idx ON recipient_consent_records (recipient_id, purpose, recorded_at DESC);

CREATE TABLE suppression_list (
    id TEXT PRIMARY KEY NOT NULL,
    recipient_id TEXT REFERENCES recipients(id) ON DELETE SET NULL,
    identifier_type TEXT NOT NULL CHECK (identifier_type IN ('telegram_user_id', 'telegram_username', 'phone')),
    normalized_value TEXT NOT NULL,
    reason TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (identifier_type, normalized_value)
);
CREATE INDEX suppression_recipient_idx ON suppression_list (recipient_id) WHERE recipient_id IS NOT NULL;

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
  );

CREATE TABLE recipient_imports (
    id TEXT PRIMARY KEY NOT NULL,
    imported_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    file_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
    total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
    imported_rows INTEGER NOT NULL DEFAULT 0 CHECK (imported_rows >= 0),
    rejected_rows INTEGER NOT NULL DEFAULT 0 CHECK (rejected_rows >= 0),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT
);

CREATE TABLE recipient_import_rows (
    id TEXT PRIMARY KEY NOT NULL,
    import_id TEXT NOT NULL REFERENCES recipient_imports(id) ON DELETE CASCADE,
    row_number INTEGER NOT NULL CHECK (row_number > 0),
    recipient_id TEXT REFERENCES recipients(id) ON DELETE SET NULL,
    row_data TEXT NOT NULL,
    error_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (import_id, row_number)
);

CREATE TABLE message_templates (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);
CREATE INDEX message_templates_category_idx ON message_templates (category) WHERE deleted_at IS NULL;

CREATE TABLE message_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    template_id TEXT REFERENCES message_templates(id) ON DELETE CASCADE,
    campaign_id TEXT REFERENCES campaigns(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (template_id IS NOT NULL OR campaign_id IS NOT NULL)
);

CREATE TABLE campaigns (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'scheduled', 'running', 'paused', 'completed', 'cancelled', 'failed', 'archived')),
    message_template_id TEXT REFERENCES message_templates(id) ON DELETE SET NULL,
    recipient_limit INTEGER NOT NULL CHECK (recipient_limit > 0),
    schedule_at TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    review_required BOOLEAN NOT NULL DEFAULT false,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);
CREATE INDEX campaigns_status_schedule_idx ON campaigns (status, schedule_at) WHERE deleted_at IS NULL;

CREATE TABLE campaign_accounts (
    campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES telegram_accounts(id) ON DELETE RESTRICT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (campaign_id, account_id)
);

CREATE TABLE campaign_recipients (
    campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES recipients(id) ON DELETE RESTRICT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'skipped', 'unsubscribed')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (campaign_id, recipient_id)
);
CREATE INDEX campaign_recipients_recipient_idx ON campaign_recipients (recipient_id, campaign_id);

CREATE TABLE campaign_schedules (
    id TEXT PRIMARY KEY NOT NULL,
    campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    starts_at TEXT NOT NULL,
    ends_at TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (ends_at IS NULL OR ends_at >= starts_at)
);

CREATE TABLE campaign_messages (
    id TEXT PRIMARY KEY NOT NULL,
    campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    recipient_id TEXT NOT NULL REFERENCES recipients(id) ON DELETE RESTRICT,
    account_id TEXT REFERENCES telegram_accounts(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'delivered', 'failed', 'cancelled')),
    telegram_message_id TEXT,
    scheduled_at TEXT,
    sent_at TEXT,
    delivered_at TEXT,
    failure_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX campaign_messages_queue_idx ON campaign_messages (scheduled_at, created_at) WHERE status = 'pending';
CREATE INDEX campaign_messages_campaign_status_idx ON campaign_messages (campaign_id, status);

CREATE TABLE message_logs (
    id TEXT PRIMARY KEY NOT NULL,
    campaign_message_id TEXT REFERENCES campaign_messages(id) ON DELETE SET NULL,
    account_id TEXT REFERENCES telegram_accounts(id) ON DELETE SET NULL,
    recipient_id TEXT REFERENCES recipients(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX message_logs_created_idx ON message_logs (created_at DESC);

CREATE TABLE conversations (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT REFERENCES telegram_accounts(id) ON DELETE SET NULL,
    recipient_id TEXT REFERENCES recipients(id) ON DELETE SET NULL,
    assigned_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    unread_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
    last_message_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (account_id, recipient_id)
);
CREATE INDEX conversations_assigned_last_message_idx ON conversations (assigned_user_id, last_message_at DESC);

CREATE TABLE conversation_messages (
    id TEXT PRIMARY KEY NOT NULL,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
    body TEXT NOT NULL,
    telegram_message_id TEXT,
    sent_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    sent_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    read_at TEXT,
    internal_note BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX conversation_messages_history_idx ON conversation_messages (conversation_id, sent_at DESC);

CREATE TABLE reports (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    report_type TEXT NOT NULL,
    parameters TEXT NOT NULL DEFAULT '{}',
    generated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    storage_key TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE notifications (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    message TEXT NOT NULL,
    read_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX notifications_unread_idx ON notifications (user_id, created_at DESC) WHERE read_at IS NULL;

CREATE TABLE activity_logs (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT,
    details TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX activity_logs_created_idx ON activity_logs (created_at DESC);
CREATE INDEX activity_logs_entity_idx ON activity_logs (entity_type, entity_id, created_at DESC);

CREATE TABLE system_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO roles (id, name, description) VALUES
    ('10000000-0000-4000-8000-000000000001', 'super_admin', 'Full system access'),
    ('10000000-0000-4000-8000-000000000002', 'admin', 'Manage assigned accounts, campaigns, recipients, and reports'),
    ('10000000-0000-4000-8000-000000000003', 'campaign_manager', 'Manage consent-aware campaign plans and templates'),
    ('10000000-0000-4000-8000-000000000004', 'viewer', 'Read-only dashboard and reports');

INSERT INTO permissions (id, name, description) VALUES
    ('20000000-0000-4000-8000-000000000001', 'dashboard.read', 'View the dashboard'),
    ('20000000-0000-4000-8000-000000000002', 'accounts.manage', 'Manage authorized Telegram account records'),
    ('20000000-0000-4000-8000-000000000003', 'proxies.manage', 'Manage proxy connection records'),
    ('20000000-0000-4000-8000-000000000004', 'recipients.manage', 'Manage recipients and consent records'),
    ('20000000-0000-4000-8000-000000000005', 'campaigns.manage', 'Manage campaign plans'),
    ('20000000-0000-4000-8000-000000000006', 'templates.manage', 'Manage message templates'),
    ('20000000-0000-4000-8000-000000000007', 'reports.read', 'View reports'),
    ('20000000-0000-4000-8000-000000000008', 'users.manage', 'Manage users and roles'),
    ('20000000-0000-4000-8000-000000000009', 'settings.manage', 'Manage system settings');

INSERT INTO role_permissions (role_id, permission_id)
SELECT roles.id, permissions.id
FROM roles CROSS JOIN permissions
WHERE roles.name = 'super_admin';

INSERT INTO role_permissions (role_id, permission_id)
SELECT roles.id, permissions.id
FROM roles JOIN permissions ON permissions.name IN (
    'dashboard.read', 'accounts.manage', 'proxies.manage', 'recipients.manage',
    'campaigns.manage', 'templates.manage', 'reports.read'
)
WHERE roles.name = 'admin';

INSERT INTO role_permissions (role_id, permission_id)
SELECT roles.id, permissions.id
FROM roles JOIN permissions ON permissions.name IN (
    'dashboard.read', 'recipients.manage', 'campaigns.manage', 'templates.manage', 'reports.read'
)
WHERE roles.name = 'campaign_manager';

INSERT INTO role_permissions (role_id, permission_id)
SELECT roles.id, permissions.id
FROM roles JOIN permissions ON permissions.name IN ('dashboard.read', 'reports.read')
WHERE roles.name = 'viewer';
