ALTER TABLE conversations ADD COLUMN telegram_peer_id TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX conversations_account_peer_unique
    ON conversations (account_id, telegram_peer_id)
    WHERE telegram_peer_id <> '';
CREATE UNIQUE INDEX conversation_messages_telegram_unique
    ON conversation_messages (conversation_id, telegram_message_id)
    WHERE telegram_message_id IS NOT NULL;

CREATE TABLE warmup_plans (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES telegram_accounts(id) ON DELETE CASCADE,
    starts_on TEXT NOT NULL,
    initial_daily_limit INTEGER NOT NULL CHECK (initial_daily_limit BETWEEN 1 AND 100),
    target_daily_limit INTEGER NOT NULL CHECK (target_daily_limit BETWEEN initial_daily_limit AND 1000),
    daily_increment INTEGER NOT NULL CHECK (daily_increment BETWEEN 1 AND 100),
    status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'paused', 'completed')),
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX warmup_plans_one_open_per_account
    ON warmup_plans (account_id)
    WHERE status IN ('planned', 'active', 'paused');

CREATE TABLE agent_links (
    id TEXT PRIMARY KEY NOT NULL,
    code TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    agent_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    view_count INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0),
    lead_count INTEGER NOT NULL DEFAULT 0 CHECK (lead_count >= 0),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at TEXT
);
CREATE INDEX agent_links_agent_created_idx ON agent_links (agent_user_id, created_at DESC);

CREATE TABLE agent_link_visits (
    id TEXT PRIMARY KEY NOT NULL,
    link_id TEXT NOT NULL REFERENCES agent_links(id) ON DELETE CASCADE,
    visited_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX agent_link_visits_link_visited_idx ON agent_link_visits (link_id, visited_at DESC);

ALTER TABLE recipients ADD COLUMN agent_link_id TEXT REFERENCES agent_links(id) ON DELETE SET NULL;
CREATE INDEX recipients_agent_link_idx ON recipients (agent_link_id) WHERE agent_link_id IS NOT NULL;
