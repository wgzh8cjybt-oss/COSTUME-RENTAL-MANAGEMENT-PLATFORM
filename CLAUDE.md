# CLAUDE.md

Costume RENTAL (not sale) platform for Ukraine. One PostgreSQL database and one backend service layer behind three
interfaces: client Telegram bot + Mini App, admin Telegram bot, web admin panel.
The owner's full requirements (Russian) are deliberately NOT stored in this public repository. Ask the owner to
re-attach the two spec files at the start of a session and read them before changing business rules. The engineering
view (data model, decisions, risks) is in `docs/ARCHITECTURE.md`.

## Working rules
- Continue from the current state of this repo; never restart from scratch. After each stage report: done, files
  created/changed, what really works, what is not done, tests run, errors found, next stage.
- Never claim a feature works if it is only UI or a stub. A service that is not connected must say "awaiting setup".
- Business rules live in the service layer (`src/server/services`, pure logic in `src/domain`). Bots and UI call
  the same services and never duplicate rules.
- Secrets only in `.env` (gitignored). Never put a token, key or real ID into tracked files, tests, commits or PR
  text. Test fixtures use obviously fake values. Scan staged changes for secrets before every commit.
- Money = integer minor units (kopiykas, UAH). Instants = timestamptz. Business dates = Europe/Kyiv calendar dates
  (shown as DD.MM.YYYY). Primary language Ukrainian; other languages go into `translations` jsonb.
- Do NOT invent business terms (day counting, prepayment hold time, discounts, late fees, buffers). They are admin
  settings; when unset the system says "not configured".

## Commands
- `scripts/dev-pg.sh start` : throw-away local PostgreSQL on :54329 (as root it runs as the postgres OS user).
- `scripts/apply-migrations.sh <db>` : recreate a scratch DB from `prisma/migrations/*/migration.sql`.
- `bun test` : integration tests on a fresh DB created by `tests/helpers/setup.ts` (`TEST_DATABASE_ADMIN_URL`).
  Tests are Bun-only until a Node DB adapter exists.
- `npm run typecheck` : `tsc --noEmit`.
- `bun run db:migrate` : apply pending migrations to `DATABASE_URL` (tracked in `schema_migrations`, advisory lock).
- Deploy: `Dockerfile` + `railway.json` (one replica, polling); owner steps in `docs/DEPLOY-RAILWAY.md`.
- `git config core.hooksPath .githooks` : turns on the secret scan (`scripts/check-secrets.sh`) before every commit;
  run it once in every fresh clone.

## Environment limits seen so far
- The Claude sandbox had no npm access, so Next.js, Prisma and Tailwind were not installed yet. `prisma/schema.prisma`
  does not exist yet: the SQL migrations are the source of truth. When npm works, run `prisma db pull` against a DB
  built from the migrations, then `prisma validate`; keep the exclusion constraint in SQL (Prisma cannot express it).
- api.telegram.org was unreachable from the sandbox, so the Telegram bot is tested against a local fake Bot API.

## Architecture decisions
- `unit_occupancies` has a GiST exclusion constraint (unit_id, tstzrange(block_start, block_end, '[)')) for rows with
  `released_at IS NULL`: PostgreSQL itself refuses two overlapping active occupancies of one physical unit.
  Rental buffers are snapshotted into the occupancy window at booking time.
- Booking transaction (to build): lock product rows in id order (FOR NO KEY UPDATE) -> idempotency check -> pick free
  units -> price -> insert rental, items, occupancies, history, outbox. The constraint is the backstop; retry on
  23P01 / 40001 / 40P01.
- Interleaved conflicting inserts into `unit_occupancies` can be resolved by PostgreSQL as "deadlock detected"
  (40P01, after deadlock_timeout) instead of an exclusion violation (23P01). The invariant holds either way, but the
  booking transaction MUST lock the product row first: competing bookings then queue and lose with a clean 23P01
  (proved in `schema.test.ts`). The test database sets deadlock_timeout = 50ms.
- Outbox: `notifications` rows are written in the same transaction as the change, unique on (channel, dedupe_key).
- Booking, payment and deposit statuses are independent columns. Deposit is never revenue.

## Status
- Done: schema parts 1-2 plus audit_log and telegram_updates (catalog, units, customers, rentals, occupancies,
  history, outbox, deliveries); Telegram foundation (Bot API client, webhook with dedupe and retry, Mini App initData
  check); client bot handlers (/start, /help, /rentals, /terms, rental details with ownership check, blocked-bot
  tracking); client bot runtime (notification worker with retries, backoff and pause on 429/401, long polling,
  webhook server with /healthz, `bun run bot:client`, `bun run bot:client:webhook`). 85 tests pass (`bun test`),
  including the runner started as a separate process against a fake Bot API (`tests/e2e`).
- Hosting chosen by the owner: Railway (Hobby). Deploy kit added (Dockerfile, railway.json, migrate script).
- Not verified against the real Telegram: the sandbox cannot reach api.telegram.org. The owner runs the bot once with
  the real token in `.env` and reports what happens.
- Next: admin product creation service (the owner must be able to add new products from the admin bot and the web
  admin), schema part 3 (payments, deposits, inspections, cleaning/repair), booking core (availability, atomic
  reservation, pricing), then web admin, admin bot, Nova Poshta, production setup (VPS + HTTPS domain, backups).
