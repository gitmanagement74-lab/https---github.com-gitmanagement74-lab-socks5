# TeleCRM

TeleCRM is a local SQLite-backed workspace for consent-aware recipient management, proxy records, campaign planning, and audit history. Campaigns are planning records only: this application does not send Telegram messages or bypass Telegram limits.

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

The API listens on `127.0.0.1:3001` by default. `APP_ORIGINS` must include the frontend origin. SQLite is a single-machine database; back up the database while the app is stopped.

## Free-tier VM deployment

The included Docker Compose setup is intended for a Linux VM with persistent disk storage. Oracle Cloud lists Always Free compute and block storage, subject to account eligibility and capacity; its signup requires payment-card verification. DuckDNS provides a free dynamic-DNS subdomain (not a registered custom domain), and Caddy obtains HTTPS certificates automatically.

1. Create a Linux VM with a persistent boot volume and an SSH key. Allow inbound TCP ports 80 and 443 in the cloud firewall; keep the app's port 3001 private.
2. Create a DuckDNS subdomain and copy `deploy/.env.hosted.example` to `.env.hosted` on the VM. Set the subdomain, DuckDNS token, matching `DOMAIN` and `APP_ORIGINS`, and a unique bootstrap administrator password. Keep this file private.
3. Place the application source on the VM using a private Git repository or another secure transfer method. This project directory currently has no Git remote configured.
4. From the project directory, run `docker compose --env-file .env.hosted up -d --build`. Caddy serves the app at `https://<your-subdomain>.duckdns.org`; the SQLite file is stored in the `telecrm_data` Docker volume.

The hosted workspace starts empty; this setup does not copy the local SQLite database or Telegram sessions. Back up the VM volume separately. Free-tier capacity, uptime, and terms are controlled by the providers and may change; a free-tier VM is not a production availability guarantee.

## Working modules

- Database-backed login with HTTP-only sessions and bootstrap administrator creation.
- Dashboard summary, proxy record CRUD/import and Telegram-route checks, Telegram account record CRUD, recipient CRUD/import/export, consent recording and withdrawal, campaign planning/archive, activity history, and workspace export.
- Telegram MTProto account sign-in with code and optional two-step verification. Sessions are encrypted in SQLite with AES-256-GCM; campaign message delivery is not implemented.
- Account health shows saved account status, connection state, daily counters, and last activity. Warm-up plans are advisory records only; they do not send messages or alter Telegram limits.
- Phone Checker validates international E.164 formatting and finds duplicates in the submitted batch, recipient records, and suppression list. It does not check Telegram registration.
- Inbox syncs private conversations only for connected Telegram accounts. Opening a conversation fetches recent messages and marks them read; individual replies are sent only after the user presses Send.
- Agent Links creates public referral forms, tracks views and submitted leads, and attributes leads to the selected workspace user. Marketing consent is optional and is recorded only when explicitly selected. Referral URLs use the current app origin; the local development server is not publicly reachable.
- Message Templates supports saved-template create, edit, and delete. Templates do not send messages.
- Users & Roles supports user creation, built-in role assignment, disabling/locking accounts, and password resets. Access changes revoke affected login sessions; user administration is restricted to super administrators.
- Campaign audience selection checks current recorded consent and suppression status. Consent withdrawal adds a suppression record and flags affected plans for review.
- CSV recipient imports require `username` and `consent` (or `opt_in`) columns. Optional columns: `first_name`, `last_name`, and `country`. Only values such as `yes`, `true`, `1`, or `opted-in` are treated as opt-in.
- CSV proxy imports require `host`, `port`, and `protocol`; optional columns are `city` and `country`. Proxy credentials are not accepted by the UI.

Telegram sign-in requires `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and a private base64-encoded 32-byte `TELEGRAM_SESSION_ENCRYPTION_KEY` in `.env`. Generate the encryption key locally with:

```powershell
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))"
```

For Telegram-only routing, optionally set `TELEGRAM_PROXY_URL` in the local `.env` to a trusted `http://[username:password@]host:port/`, `https://[username:password@]host:port/`, `socks5://[username:password@]host:port`, or `mtproxy://host:port?secret=<URL-encoded-secret>` endpoint. MTProxy secrets must decode to a supported 16-byte key, `dd`-prefixed 16-byte key, or `ee`-prefixed key plus domain; URL-encode special characters such as `+`. The app does not select or provide a VPN/proxy service, and this setting does not route other app or system traffic. Keep proxy credentials and MTProxy secrets private; do not paste them into chat. Restart the API after changing `.env`.

Telegram login codes and optional two-step verification passwords are entered in the local app and are never written to the database. Proxy route checks use the server's `TELEGRAM_PROXY_URL` and only run for matching host, port, and protocol records; checks connect to Telegram without requesting a login code and can take up to 90 seconds. A successful route check does not validate the API ID or hash. If the connection is reset, ask the provider whether it permits Telegram MTProto traffic over TCP port 443. Inbox access requires Telegram API credentials and a connected account. Campaigns remain planning records and do not send messages. Delivery reporting is not implemented.

## Checks

```powershell
npm run lint
npm run typecheck:server
npm run db:check
npm run build
```

`db:check` applies the SQLite migration to an in-memory database and checks consent eligibility, suppression, and username uniqueness. `npm run db:migrate` initializes the persistent database configured by `DATABASE_PATH`.
