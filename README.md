# TeleCRM

TeleCRM is a local SQLite-backed workspace for consent-aware recipient management, Telegram account connections, scheduled campaigns, and audit history. Campaign delivery uses Telegram's standard API; it does not bypass Telegram limits.

## Run locally

Requirements: Node.js 22.13+ and npm. SQLite is provided by Node's built-in `node:sqlite` module; no database server, Docker, or native SQLite package is needed.

1. Copy `.env.example` to `.env` and set a unique `BOOTSTRAP_ADMIN_PASSWORD` of at least 12 characters. The default database path is `./data/telecrm.sqlite`.
2. Install dependencies and start the app:

   ```powershell
   npm install
   npm run dev
   ```

   On first startup, TeleCRM creates the `data` directory and SQLite file, applies migrations, and creates the bootstrap administrator. Sign in with `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD`.

To initialize the database without starting the app, run `npm run db:migrate`. Application startup also applies any pending migrations. Keep `.env` and the `data` directory private; both are excluded from Git.

The API listens on `127.0.0.1:3001` by default. Same-origin requests are accepted; `APP_ORIGINS` must include any separate frontend origins. SQLite is a single-machine database; back up the database while the app is stopped.

### Run a production build on another PC

1. Clone or copy the project source, including `server/migrations/`. Those SQL files are tracked by Git; `.gitignore` excludes generated `build/` output and the local `data/` database, not migrations.
2. Install Node.js 22.13+ and npm, copy `.env.example` to `.env`, and set a unique `BOOTSTRAP_ADMIN_PASSWORD`.
3. From the project directory, run:

   ```powershell
   npm install
   npm run build
   npm run start
   ```

   The build copies SQL migrations into `build/server/migrations/`. On startup, the app creates a fresh local database if needed and applies every migration not already listed in `schema_migrations`. You normally do not need to run `npm run db:migrate` separately.

Each PC uses its own ignored `data/` database unless you deliberately transfer a backup while the app is stopped. To restore encrypted Telegram sessions on another PC, also configure the same private `TELEGRAM_SESSION_ENCRYPTION_KEY`; keep it and all `.env` values secret.

## Cloudflare Tunnel deployment

The Docker Compose setup runs TeleCRM with a persistent SQLite volume and exposes it through an outbound Cloudflare Tunnel. The app port is not published on the VM, so no inbound firewall ports are needed. A stable public hostname requires a domain active in your Cloudflare account; Cloudflare Quick Tunnels use temporary hostnames and are not suitable for this persistent deployment.

1. Create a Cloudflare Tunnel in the Cloudflare dashboard and add a Public Hostname route for your domain. Set its service to `http://telecrm:3001`. Before publishing it, consider protecting the hostname with Cloudflare Access.
2. Copy `deploy/.env.hosted.example` to `.env.hosted` on the VM. Set `APP_ORIGINS` to the exact HTTPS hostname, and set a unique bootstrap administrator email and password. Keep `.env.hosted` private.
3. Copy `deploy/cloudflare-tunnel-token.example` to `deploy/cloudflare-tunnel-token` and replace its contents with the tunnel token from Cloudflare. The token file is git-ignored and mounted read-only into cloudflared; never commit or share it.
4. Place the application source on the VM using a private Git repository or another secure transfer method. This project directory currently has no Git remote configured.
5. From the project directory, run `docker compose --env-file .env.hosted up -d --build`. Cloudflared connects to Cloudflare and forwards the configured hostname to TeleCRM; the SQLite file is stored in the `telecrm_data` Docker volume.

The hosted workspace starts empty; this setup does not copy the local SQLite database or Telegram sessions. Back up the VM volume separately. Cloudflare Tunnel provides the network tunnel, not a VM or a registered domain; the app and SQLite database still need to run on a machine that stays online. Keep the host firewall closed to inbound app traffic. Protect `.env.hosted` and the tunnel token, and rotate any credentials previously pasted into chat.

## Working modules

- Database-backed login with HTTP-only sessions and bootstrap administrator creation.
- Dashboard summary, proxy record CRUD/import and Telegram-route checks, Telegram account record CRUD, recipient CRUD/import/export, consent recording and withdrawal, scheduled campaign delivery, activity history, and workspace export.
- Telegram MTProto account sign-in with code and optional two-step verification. Sessions are encrypted in SQLite with AES-256-GCM. ZIP account import reads international phone numbers from entry names and numeric top-level account folders; session contents are not imported, and accounts require normal sign-in.
- Account health shows saved account status, connection state, daily counters, and last activity. Daily limits can be changed individually or in bulk for selected accounts. Warm-up plans are advisory records only; they do not send messages or alter Telegram limits.
- Phone Checker validates international E.164 formatting and finds duplicates in the submitted batch, recipient records, and suppression list. It does not check Telegram registration.
- Inbox shows private conversations from all connected accounts in one list, with unread conversations first and the owning account identified on each thread. Sync all connected accounts from one action; messages before each account's inbox start time are filtered out, and earlier history is not imported by the inbox. Same-contact threads remain separate per account, and replies are sent only after the user presses Send.
- Agent Links creates public referral forms, tracks views and submitted leads, and attributes leads to the selected workspace user. Marketing consent is optional and is recorded only when explicitly selected. Referral URLs use the current app origin; the local development server is not publicly reachable.
- Message Templates supports saved-template create, edit, and delete. Templates do not send messages.
- Campaign and message-template text supports spintax groups such as `{Hi|Hello|Hey}` and the `{{name}}` and `{{link}}` variables. One option is selected per recipient at delivery; `{{link}}` uses the campaign’s HTTP(S) URL and is required when the template uses it.
- Users & Roles supports user creation, built-in role assignment, disabling/locking accounts, and password resets. Access changes revoke affected login sessions; user administration is restricted to super administrators.
- Recipient records require only a name and international-format phone number. New records are not eligible for campaigns until an administrator records verified opt-in.
- Administrators can select recipients for bulk removal; removed contacts' phone and Telegram identifiers are retained in the suppression list to prevent future campaign delivery.
- Campaigns require one or more connected Telegram accounts, an explicit selection of eligible recipients, a saved message template or custom message, and a future date/time. Recipients are assigned evenly across the selected accounts. The worker re-checks consent and suppression immediately before delivery and enforces each account's configured daily limit, up to 20 messages per account per day. Account failures do not pause delivery through the other selected accounts; messages waiting on unavailable accounts are reassigned when possible or remain queued until an account is available. A phone number must resolve to a reachable Telegram account; Telegram may retain an imported contact.
- The server restores saved sessions for previously connected accounts at startup. Temporary Telegram network errors retain the saved session and mark the connection for retry instead of invalidating the account. Disconnecting or removing one account does not pause a campaign if another selected account is available. Messages explicitly blocked before sending can be retried on another selected account; a server stop during an in-flight message is marked unknown/failed rather than automatically retried to avoid duplicates.
- Telegram account daily campaign limits can be set per account from 1 to 20 messages; the worker enforces the lower of this setting and the conservative system cap.
- CSV recipient imports accept a UTF-8 CSV with a `name` (or `first_name` and optional `last_name`) plus `phone_number` column; common `phone`, `mobile`, and `number` headers are also accepted. `consent` (or `opt_in`) is optional and only values such as `yes`, `true`, `1`, or `opted-in` count as opt-in. Use `name,phone_number,consent` for exports.
- CSV proxy imports require `host`, `port`, and `protocol`; optional columns are `city` and `country`. Proxy credentials are not accepted by the UI.

Telegram sign-in requires `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and a private base64-encoded 32-byte `TELEGRAM_SESSION_ENCRYPTION_KEY` in `.env`. Generate the encryption key locally with:

```powershell
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))"
```

For Telegram-only routing, optionally set `TELEGRAM_PROXY_URL` in the local `.env` to a trusted `http://[username:password@]host:port/`, `https://[username:password@]host:port/`, `socks5://[username:password@]host:port`, or `mtproxy://host:port?secret=<URL-encoded-secret>` endpoint. MTProxy secrets must decode to a supported 16-byte key, `dd`-prefixed 16-byte key, or `ee`-prefixed key plus domain; URL-encode special characters such as `+`. The app does not select or provide a VPN/proxy service, and this setting does not route other app or system traffic. Keep proxy credentials and MTProxy secrets private; do not paste them into chat. Restart the API after changing `.env`.

Telegram login codes and optional two-step verification passwords are entered in the local app and are never written to the database. Proxy route checks use the server's `TELEGRAM_PROXY_URL` and only run for matching host, port, and protocol records; checks connect to Telegram without requesting a login code and can take up to 90 seconds. A successful route check does not validate the API ID or hash. If the connection is reset, ask the provider whether it permits Telegram MTProto traffic over TCP port 443. Inbox and campaign delivery require Telegram API credentials and an authenticated, connected account. Campaigns send only to explicitly selected contacts with recorded consent and no suppression.

## Checks

```powershell
npm run lint
npm run typecheck:server
npm run db:check
npm run build
```

`db:check` applies all SQLite migrations to an in-memory database and checks consent eligibility, username/phone uniqueness, phone suppression, Telegram account identity reuse, and campaign delivery state. `npm run db:migrate` initializes the persistent database configured by `DATABASE_PATH`.
