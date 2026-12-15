# Local development — database and `.env`

The Prisma schema is **PostgreSQL only** (committed in `prisma/schema.prisma`). You do **not** flip the provider in git for deploy vs local — you only change **which database URLs** are in your **local `.env`** (gitignored).

## What gets committed vs what does not

| Committed | Not committed |
|-----------|----------------|
| `docker-compose.yml`, `docker/postgres/init/*` | `.env` — your real URLs and secrets |
| `.env.example` — **templates** with placeholder/local-safe values | Production Neon URLs (paste only in Vercel + your private `.env` when needed) |

Using the **same placeholder passwords** in `.env.example` as in `docker-compose.yml` is intentional: they are **local-only** defaults, not production secrets.

## Option A: Docker Postgres (recommended)

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) (Windows / macOS) or Docker Engine (Linux).

   `npm run db:up`, `npm run relay:build`, and `npm run test:wb-sync` call `ensure:docker` first: if the daemon is down, they start Docker Desktop (or `systemctl start docker` on Linux) and wait up to **180s** (override with `DOCKER_WAIT_TIMEOUT_MS`).

2. Start Postgres:

   ```bash
   npm run db:up
   ```

   This creates:

   - Database `tutoring_notes` — for `next dev`
   - Database `tutoring_notes_test` — for `npm test` (see `jest.global-setup.ts`)

3. Copy `.env.example` → `.env` and use the **Local Docker** URLs already shown there (`DATABASE_URL` + `DIRECT_URL` pointing at `tutoring_notes` on `127.0.0.1:5432`).

4. Apply the schema:

   ```bash
   npm run db:push
   ```

5. Run the app: `npm run dev`

To stop Postgres: `npm run db:down`  
To reset Docker data completely (wipes DBs): `docker compose down -v` then `npm run db:up` again.

## Option B: Neon dev branch (no Docker)

Create a free Neon project or a **branch** used only for development. Put the **pooled** URL in `DATABASE_URL` and **direct** URL in `DIRECT_URL` in your `.env`. Run `npm run db:push` once.

Jest still defaults to `postgresql://...@127.0.0.1:5432/tutoring_notes_test` unless you set `TEST_DATABASE_URL` in `.env` to a separate Neon database/branch for tests.

## Prod → dev DB mirror harness (destructive-op scripts)

Some maintenance CLIs assume **matching schema** plus realistic prod-like rows while pointing at Neon **development** blobs or tokens (for example [`scripts/blob-cleanup.mjs`](../scripts/blob-cleanup.mjs) runbook). Typical patterns:

### Neon-native copy

1. In the Neon console, duplicate the prod branch via **Branch from parent** into a disposable dev branch (`prod-mirror-<date>`), or refresh an existing mirror branch periodically.
2. Put that branch URL in **`DEV_DATABASE_URL`** (or **`PROD_DATABASE_URL` when practising against a cloned snapshot only—never confuse with live prod**) while practising `--dry-run` flows.

### Logical dump restore (PostgreSQL)

From a workstation with networking to both Neon endpoints:

```bash
pg_dump "$PRODUCTION_URL" \
  --no-owner --format=custom --file tutoring-notes-prod.dump

pg_restore "$DEV_MIRROR_URL" \
  --no-owner --clean --if-exists tutoring-notes-prod.dump
```

On Windows shells, substitute `set` / `$env:` as needed. Prefer **temporary** Neon branches dedicated to rehearsals so Preview traffic never shares credentials with practise dumps.

**Rule of thumb:** any script that deletes shared infrastructure (blobs + DB-backed references) rehearses against a **cloned** database first and only swaps in live Neon URLs plus `--delete` after manual review.

## Vercel / production

Set `DATABASE_URL` and `DIRECT_URL` in the Vercel project to your **production** Neon strings. No code change — only host env vars.

### Production Neon (tables / schema)

**Default:** Vercel runs **`prisma migrate deploy`** on every production build, using `DATABASE_URL` + `DIRECT_URL` from Vercel. You usually **do not** run anything manually for the live DB.

**Fallback** (broken deploy, emergency): from this folder, with Neon’s pooled + direct strings:

```powershell
$env:DATABASE_URL = "<pooled connection string>"
$env:DIRECT_URL   = "<direct connection string>"
npx prisma migrate deploy
```

Or **`scripts\push-schema-neon.ps1`** (uses `db push` — prefer `migrate deploy` when possible). See **[DEPLOY.md](./DEPLOY.md)**.

## Whiteboard regression net (`npm run test:wb-sync`)

Real-browser Playwright tests over a **local Docker relay** (not production `wss://wb.mortensenapps.com`). Requires Docker Desktop, Node 20+, and local Postgres (`npm run db:up`). Optional: `BLOB_READ_WRITE_TOKEN` in `.env` for image/PDF invariants 7 and 8 (tests self-skip if unset).

**You do not need to edit `.env` for `DATABASE_URL`.** The harness forces local Docker Postgres (`postgresql://postgres:postgres@127.0.0.1:5432/tutoring_notes`) for the Playwright runner (globalSetup + seed), the dev `webServer` (`prisma db push` + `npm run dev`), and both set `DIRECT_URL` to the same value. A **host safety rail** aborts immediately if the effective `DATABASE_URL` host is not `localhost` / `127.0.0.1` — so Neon/production URLs in `.env` cannot be used even by mistake.

1. `npm run db:up` (schema is applied by Playwright’s `prisma db push` on first run; `npm run db:push` is optional beforehand).
2. One-time relay image: `npm run relay:build` (builds `wb-relay-local` from sibling `../whiteboard-sync`).
3. Run the gate: `npm run test:wb-sync` (Jest whiteboard suites + Playwright `wb-regression` project).

Playwright starts the Next dev server on port **3100** with `WHITEBOARD_SYNC_URL=ws://localhost:3002` and polls `http://localhost:3002/` until the relay is up. See `docs/PLATFORM-ASSUMPTIONS.md` §9.4–9.5.

Pre-merge: any whiteboard-touching branch must show green `npm run test:wb-sync` before `git merge --no-ff` (see `AGENTS.md`).

## A second Playwright stack

Unset env is the default stack: Next on **3100** and **3101**, relay on **3002** (container name `wb-relay-local`), prod-shape on **3102**, Playwright database `tutoring_notes`, Jest database `tutoring_notes_test`, output directory `test-results`. The relay image is still `wb-relay-local` and still listens on 3002 inside the container; only the published host port changes.

One default stack at a time. Whoever runs it (Playwright, DB-backed Jest, `next dev` / `next start`, or `test:prod-shape`) holds the lock file `$env:TEMP\tn-pw.lock`. Do not delete a lock you did not create. A stack that uses other ports and another database does not need that lock.

| Env | Unset means |
|---|---|
| `PW_PORT` | `3100`. The second dev port is `PW_ALT_PORT`, or `3101` when `PW_PORT` is 3100, otherwise `PW_PORT + 1`. |
| `PW_RELAY_PORT` | `3002`. `WHITEBOARD_SYNC_URL` follows it. The image is `wb-relay-local`. On 3002 the container is unnamed (Docker auto-names it, as before). Any other port runs as container `wb-relay-local-<port>`. |
| `PW_DB_NAME` | Playwright stays on `tutoring_notes` and Jest stays on `tutoring_notes_test`. When set, both use that database name on `127.0.0.1` unless `TEST_DATABASE_URL` is already set (Jest keeps the explicit URL). The host guard still refuses any non-local host. |
| `PW_OUTPUT_DIR` | `test-results` |
| `PW_REPORT_DIR` | Playwright's default reporter. Set this so two runs do not share `playwright-report`. |
| `PW_AUTH_DIR` | `tests/integration/.auth`. `integration-setup` and `openTutorAndStudent` follow it. |
| `PW_DIST_DIR` | `.next`. Set this only when two `next dev` processes share one worktree. Prefer one worktree per stack and leave it unset. Next rewrites the tracked `next-env.d.ts` and `tsconfig.json` to name the custom dist dir; never commit those two files after such a run. |
| `PW_PROD_SHAPE_PORT` | `3102` |
| `PW_BLOB_DIR` | `wb-shard-blobs` (or `<PW_OUTPUT_DIR>-blobs` when `PW_OUTPUT_DIR` is set) |

Docker init creates `tutoring_notes` and `tutoring_notes_test` only. Create any other database once:

```powershell
docker compose exec -T postgres psql -U postgres -c "CREATE DATABASE tutoring_notes_pw_a;"
```

The relay image is still the one-time `npm run relay:build`. Set `WB_SKIP_3101_WEBSERVER=1` when the run does not need the second Next server. Example for a stack beside the default:

```powershell
$env:PW_PORT = "3200"
$env:PW_RELAY_PORT = "3012"
$env:PW_DB_NAME = "tutoring_notes_pw_a"
$env:PW_OUTPUT_DIR = "test-results-pw-a"
$env:PW_REPORT_DIR = "playwright-report-pw-a"
$env:PW_AUTH_DIR = "tests/integration/.auth-pw-a"
$env:PW_DIST_DIR = ".next-pw-a"
$env:WB_SKIP_3101_WEBSERVER = "1"
npm run test:wb-playwright:tags -- @wb-chrome
```

## Real-preview run

Proves the **deployed** preview, not the local Docker stack: a real TURN relay, and real transcription and notes through OpenAI. There is no `webServer` and `PLAYWRIGHT_TEST` must stay unset (`/api/test/*` 404s on the preview).

One-time bootstrap (headed; Andrew has to be present for the confirmation emails and, unless the tutor email was allowlisted before signup, for Approve on the operator account):

```powershell
$env:PREVIEW_TUTOR_EMAIL = "<tutor email>"
$env:PREVIEW_TUTOR_PASSWORD = "<tutor password>"
$env:PREVIEW_PARENT_EMAIL = "<parent email>"
$env:PREVIEW_PARENT_PASSWORD = "<parent password>"
$env:PREVIEW_LEARNER_NAME = "<learner display name>"
$env:PREVIEW_LEARNER_USERNAME = "<username>"
$env:PREVIEW_LEARNER_PIN = "<6-digit PIN>"
npm run test:preview:bootstrap
```

The script pauses in the Playwright inspector for each email link and, if the tutor is still waitlisted, for operator Approve at `/admin/tutor-approvals`. It saves cookies and the authenticator secret under `tests/preview/.auth/` (gitignored). Reruns skip steps the UI already shows as done.

Then:

```powershell
npm run test:preview
```

Each lesson run costs under $0.05 in real OpenAI. It writes the session to the shared preview-dev Neon branch. The test deletes that session through the UI. Recording blobs remain.

Regenerate the speech wav with `powershell -File scripts/make-preview-speech-wav.ps1` after changing the `$sentence` line in that script. The script rewrites `tests/fixtures/preview-speech.json`, including `sentenceSha256`. The preview spec checks that the json sentence matches the script and that the hash matches the sentence, so a wav left behind after a sentence edit fails before the lesson starts.

Transcription and the notes draft for an ended session do not wait on the `transcribe-sweep` cron. End calls `kickSessionChunksAction` and `triggerNotesGenerationAction` from `finalizeWhiteboardSessionFromBackend` in `src/app/admin/students/[id]/whiteboard/actions.ts`. Those helpers schedule the workers with `after()` (`src/lib/recording/chunk-transcribe-enqueue.ts`, `src/lib/recording/notes-enqueue.ts`). The cron is a Production backstop for orphaned rows. Vercel does not run crons on Preview, and this lesson does not need that cron. The notes poll still waits up to 300s because the `after()` reduce polls chunk transcription for up to about 4.5 minutes, and the notes UI marks the draft timed out at 5 minutes.

## Organization Jest suites (`npm run test:org-db`)

Runs the two org integration suites (`src/__tests__/org/org-slice1.integration.test.ts` and `org-learner.integration.test.ts`) in **one process** (`--runInBand`) against their own database, `tutoring_notes_org_test`, on the same local Docker Postgres. Both suites refuse to run on any other database (they check `current_database()`), so org rows never land in `tutoring_notes_test`. Default `npx jest` ignores these two files. Run this command after `npm run db:up`.

- **Hardcoded URL.** `scripts/test-org-db.mjs` uses `postgresql://postgres:postgres@127.0.0.1:5432/tutoring_notes_org_test` (the local Docker credentials from `.env.example`). It is not read from `.env`.
- **It overrides your environment.** The script sets `TEST_DATABASE_URL`, `DATABASE_URL` and `DIRECT_URL` to that URL, and `ADMIN_EMAIL=org-operator@example.com` / `OPERATOR_EMAILS=env-operator@example.com`, for the child jest process only. Whatever is in `.env` or your shell for those variables is ignored for this run.
- **It resets that database every run.** `jest.global-setup.ts` runs `prisma db push --force-reset` on `TEST_DATABASE_URL`, so `tutoring_notes_org_test` is wiped and rebuilt each time. Never point anything you care about at it.
- **Create it once.** `docker/postgres/init` only creates `tutoring_notes_test`. If `tutoring_notes_org_test` is missing: `docker compose exec postgres psql -U postgres -c "CREATE DATABASE tutoring_notes_org_test;"`.
- **Why a separate command.** Both suites seed `org-operator@example.com`; run in one process they share that row through `upsertAdminByEmail` (`src/__tests__/helpers/org-seed.ts`) instead of colliding on its unique email.

## NOTES_AUTH_WALL — notes share-page auth gate

`NOTES_AUTH_WALL` controls whether `/s/[token]` notes pages require authentication.

| Value | Behavior |
|---|---|
| **unset or `false`** (default) | Grace window: anonymous access preserved exactly as today. |
| **`true`** | Wall on: `/s/*` pages and their API dependencies require an AccountHolder or Learner session. |

**Local smoke procedure:**
1. `NOTES_AUTH_WALL=false` (or unset): open `/s/<any-token>` in incognito → notes load anonymously. ✓
2. `NOTES_AUTH_WALL=true`: same URL → redirected to `/account/login`. Log in as owning parent → redirected back → notes shown. ✓

Add to your `.env` to toggle:
```
NOTES_AUTH_WALL=true
```

Leave unset (or false) for routine local development unless you are smoke-testing the auth wall specifically. The wall is only flipped to `true` in production at the v1→master cutover, after all of Sarah's families have completed the claim flow.

## Migrating from old SQLite `dev.db`

If you previously used SQLite, that file is obsolete for this schema. Start Postgres (Docker or Neon), point `.env` at it, run `npm run db:push`, and recreate admin data via `/setup` if needed. Optionally export/import data separately — not automated here.
