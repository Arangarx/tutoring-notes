# Pre-pilot audit — 2026-12-16

**Date:** 2026-12-16

**Audited tip:** `f7d22110` on `master`. The four lanes read that commit. Production application code is `5d84a96a` (the A/V glare merge, promoted to [usemynk.com](https://usemynk.com)). Lane 4 checked that every commit after `5d84a96a` through `06753139`, including `f7d22110`, is documentation, and that the non-docs diff after `5d84a96a` is empty. A docs commit does not ship a relay or env fix. This note is documentation too.

**Method.** Four read-only lanes:

| Lane | Model | Question |
|---|---|---|
| 1 | Grok | July must-do table and `docs/handoff/LAUNCH-STATE.md` against the code |
| 2 | Sonnet | Security of the request paths a stranger can reach |
| 3 | Sonnet | Privacy and Terms promises against what the code does |
| 4 | Grok | Hosted services: Vercel, Fly, Neon, TURN, mail, Google, monitoring |

No tests were run. Nothing was executed against production except read-only Vercel, Fly, and Neon queries. No env values were read. Lane 2 did not fully review the admin settings pages, the erasure internals, or the `/s/*` render components. Lane 3 could not fetch the live mortensenapps.com umbrella policy. Neither lane read `docs/archive/`.

**Orchestrator checks the same day, env names only:**

| Name | Result |
|---|---|
| `CRON_SECRET` | Set on production. The transcribe queue (S1 / H1) is not anonymously callable today. The route must still fail closed. |
| `NOTES_AUTH_WALL` | Set on preview only. The production share wall stays on. |
| `PLAYWRIGHT_TEST` | Not set on production. The fixed test OTP (S8 / L1) is inactive there. The code must still be gated. |

The ranked lists below are the orchestrator's synthesis. Appendices A–D keep every finding from each lane, with the lane's file:line citations. A `~` before a line number means that lane marked the number approximate. Privacy and Terms line numbers in Appendix C are about ±5 lines. Copy edits follow `docs/LEGAL-SYNC.md`.

Approving a tutor or family who is a stranger waits on the three T0 lists. Real pilot lessons also wait on the reliability list. The Andrew-only list cannot be done inside this repo.

## Before any stranger is approved

### T0 security

**S1. One blob-URL check, and the transcribe queue must fail closed.** An approved tutor can end a session with a snapshot or events URL on an attacker host. Opening the snapshot or replay sends the store-wide blob token (`Authorization: Bearer`) to that host. The holder can then read or delete every tenant's recordings, boards, and assets. This is also server-side request forgery. The chunk-transcribe route has the same shape when its secret is missing, and that path also spends Whisper quota and writes transcripts.

**Evidence.** `src/app/admin/students/[id]/whiteboard/actions.ts` ~1067–1194 stores `eventsBlobUrl` and `snapshotBlobUrl` with no host check. The same file ~890–935 accepts `lateEventsUrl` and `finalEventsBlobUrl` when they match `/^https?:\/\//`. `src/app/api/whiteboard/[sessionId]/snapshot/route.ts` ~65–70 and `src/app/api/whiteboard/[sessionId]/events/route.ts` ~102 fetch the stored URL with the blob token. The same pattern is in `src/lib/share/proxy-share-resource.ts` ~245, `src/lib/audio/proxy-stream.ts` ~59, `src/lib/blob.ts` ~78–106, and `src/app/admin/students/[id]/actions.ts` ~511 and ~1643. `ALLOWED_BLOB_HOST_RE` in `src/lib/blob-harness.ts` ~13 is unanchored, so `https://evil.com/?//blob.vercel-storage.com/` passes. `src/app/admin/students/[id]/actions.ts` ~418 uses `.includes("blob.vercel-storage.com")`. `src/app/api/queues/chunk-transcribe/route.ts` ~55–66 runs its secret check only inside `if (secret)`.

**Fix.** Add one `assertOwnedBlobUrl(url, expectedPrefix)` that parses with `new URL`, requires https, requires the hostname to end with `.blob.vercel-storage.com`, and requires the path to sit under that session's prefix. Call it on write. Refuse to attach the bearer token unless it passes. On the queue route, respond 401 when the secret is missing, and run the same validator on `chunkBlobUrl`.

**Today.** `CRON_SECRET` is set on production, so an anonymous caller cannot use the queue route today. Cron routes and the erasure worker already fail closed. The blob-URL check is still required, and the queue must still reject a missing secret.

**S2. An org instructor can open any org learner's page.** `src/app/admin/students/[id]/page.tsx` ~80–86 treats `admittedOrgInstructor` as enough and renders learner and session metadata. The notes and account pages use `canAccessStudentRow` and are fine. Lane 1 recorded the same remainder under W7 polish.

**Fix.** Use the same session-tutor check as `src/lib/org-session-access.ts`.

**S3. Approval, verified email, and 2FA belong in `getStudentScope`, and an allowlisted signup stays unapproved until the email is verified.** `assertOwnsStudent` / `getStudentScope` do not check approval, email verification, or 2FA. Middleware does not cover server actions, so a signed-in unapproved tutor can call actions directly, and a waitlisted tutor can call every action that lacks `assertTutorApproved`. Separately, `resolveSignupApproval` in `src/lib/auth-db.ts` and `src/lib/tutor-approval-scope.ts` marks an allowlisted email APPROVED before the address is verified. Anyone who can receive or race that address can set the password and arrive already approved.

**Fix.** Check approval, email verification, and 2FA inside `getStudentScope`. Defer APPROVED until `emailVerifiedAt`.

**S4. OAuth connect needs a state nonce, and the Gmail callback must not redirect off-site.** `src/app/api/auth/gmail/connect/route.ts` ~33 and `src/app/api/auth/calendar/callback/route.ts` ~29–40 put only `{returnTo}` in `state`, and nothing is verified on return. An attacker can send a tutor a callback link carrying the attacker's Google `code`. The tutor's account is then bound to the attacker's Gmail or Calendar. Parent mail goes out from the attacker's mailbox, and student names and times are written to the attacker's calendar. On the Gmail callback, `src/app/api/auth/gmail/callback/route.ts` ~21 does `new URL(returnTo)` on attacker-chosen `state.returnTo`. A value of `//evil.com` redirects off-site. Calendar already uses `safeCalendarOAuthReturnTo`. The lane rated the redirect MEDIUM, and noted that the victim still has to hit the callback with that state.

**Fix.** Put a random nonce in an HttpOnly cookie and compare it to `state` in the callback. Reuse `safeCalendarOAuthReturnTo` for Gmail.

**S5. Durable throttles on tutor login and signup, and `sendUpdateEmail` only for approved tutors to that student's contacts, with a daily cap.** Tutor login limits live in an in-memory per-isolate map (`src/lib/rate-limit.ts`, `src/middleware.ts`). Distributed guessing against tutor passwords is barely limited. The durable `checkAndIncrementAuthThrottle` already exists and is used for account-holder login, 2FA, and OTP send. `src/app/signup/actions.ts` and `src/app/api/auth/account-holder/signup/route.ts` have no limit of their own, so a bot can flood the verify mail, the "account already exists" mail, and the operator notification. `sendUpdateEmail` at `src/app/admin/students/[id]/actions.ts` ~962–1055 takes an arbitrary `toEmail`, with no rate limit and no `assertTutorApproved`. Any account, including a waitlisted one, can send mail through the platform SMTP fallback (`src/lib/email.ts`). Lane 1's related remainder: the 20-students-per-day cap is durable (`src/app/admin/students/actions.ts:37` and `:149`), and the learner PIN lock is durable, while the 10-per-15-minute create-student burst limiter is in memory (`src/lib/rate-limit.ts:2`) and resets on a cold start.

**Fix.** Key a durable throttle on the normalized email in the tutor credentials `authorize` path. Add a durable throttle per IP and per target email on both signups. Require an approved tutor for `sendUpdateEmail`, cap sends per day, and restrict recipients to that student's contacts. Move the create-student burst limiter onto the same durable counter.

**S6. A per-tutor daily cap on OpenAI and TURN.** `generateNoteFromTextAction` (`src/app/admin/students/[id]/actions.ts:248`), transcription, and TURN minting on page load are gated only by approval. One approved stranger can run up OpenAI and TURN cost. Spend today is visible only as `CostEvent` rows (see O1).

**Fix.** Add a per-tutor daily token cap and a per-tutor daily TURN minute cap. Both fail closed.

**S7. SVG downloads stay sandboxed, and account-holder verify links are one-time.** The asset proxies (`src/lib/whiteboard/proxy-blob-asset.ts`, `src/lib/whiteboard/blob-asset-in-scope.ts`, whose `PATH_RE` is unanchored) return the stored content type inline. The CSP allows `'unsafe-inline'`, so an uploaded SVG with script can run on our origin if a signed-in user opens the link. Separately, `src/app/verify-email/route.ts` ~50–75 mints a fresh session on every replay within 24 hours. A leaked link is account takeover, and replaying it also revokes the owner's sessions.

**Fix.** Force `Content-Disposition: attachment` and `Content-Security-Policy: sandbox` for SVG, or refuse SVG. Make the verify link one-time, or require login after the first use.

**S8. The fixed test OTP is allowed only when the harness check says so.** `src/lib/otp-challenge.ts` ~239 and ~267, `src/lib/two-factor-enrollment.ts` ~37, and `src/app/admin/students/[id]/actions.ts` ~269 accept the fixed code `847291` when `PLAYWRIGHT_TEST=1`. The other test routes are locked in production by `src/lib/playwright-test-route.ts`. This constant is not.

**Fix.** Gate those branches on `isPlaywrightHarnessActive()` (`src/lib/playwright-harness.ts`).

**Today.** `PLAYWRIGHT_TEST` is not set on production, so the constant is inactive there. The gate still has to land before a preview or a leaked env name can turn it on.

### T0 data and legal honesty

All copy edits follow `docs/LEGAL-SYNC.md`: classify umbrella versus product text, update the sync date and the in-UI "Last updated" string, and keep `master` honest about behavior the app actually has.

**D1. Session delete and student delete must delete the audio, events, and snapshot blobs, and the blob delete has to happen before the student row is gone.** `src/app/admin/students/[id]/actions.ts:838–841` deletes the student in the database only. `src/app/admin/students/[id]/whiteboard/notes-actions.ts:477–481` states that audio, events, and snapshot blobs are not deleted. The dialog at `src/components/whiteboard/TutorNotesSection.tsx:670` asks "Delete this session and all recording data?" and `src/app/privacy/page.tsx` ~343 says the data stays until the tutor deletes that session. The blobs survive and can only be found by the manual `scripts/blob-cleanup.mjs`. After a student delete, `enumerateLearnerFamilyBlobs` can no longer find them, so a later erasure cannot either. This includes a minor's voice.

**Fix.** Delete those blobs inside `deleteWhiteboardSessionAndDataAction` and inside `deleteStudent`. On student delete, delete the blobs first, while the rows that point at them still exist.

**D2. Erasure scrubs `EmailMessage`.** `src/lib/erasure/process-erasure-job.ts:156–260` clears blobs, transcripts, recordings, notes, the name, and the parent email. It leaves `EmailMessage` (`prisma/schema.prisma:754`), which holds recipient, body, and link. The privacy page's 30-day promise reads as if that mail is gone too. `docs/LEGAL-SYNC.md` already says erasure also leaves Google Calendar events, logs, the OpenAI side, and Neon backups.

**Fix.** Scrub `EmailMessage` for that family in the erasure job. On the privacy page, list what a completed erasure still leaves behind.

**D3. Privacy copy has to match retention, token storage, and the processors we actually use.** Three claims are wrong or unfinished, and several processors are missing from the page.

The page says "We do not retain children's personal information indefinitely" (`src/app/privacy/page.tsx` ~337–339 and ~451–453). Audio, transcripts, and notes stay until a person deletes them. There is no age-out job. The next sentence on the page already says that, so the two sentences contradict each other. Delete the "not retained indefinitely" sentence, unless a real retention job exists.

Gmail and Calendar tokens are described as "secure database storage" (`src/app/privacy/page.tsx` ~172 and ~198). `OAuthEmailConnection.refreshToken` is a plain `String` (`prisma/schema.prisma:1104–1109`). Encrypt it with `src/lib/crypto/at-rest.ts`, or say "stored in our database".

These are collected or sent and are not on the subprocessor or data list. Add them:

| What | Where the code shows it |
|---|---|
| Cloudflare TURN (peer IPs and encrypted media relay) | `src/lib/av/turn-ice-servers.ts` |
| Google STUN (user IPs sent to Google) | `src/lib/av/peer-mesh.ts:63–64` |
| Whiteboard relay `wb.mortensenapps.com` | self-hosted WebSocket; absent from the subprocessor list |
| SMTP provider for tutor and parent mail, including claim invites and one-time codes | `src/lib/env.ts:16–21`. The page names Gmail and does not name this provider. |
| `ProductEvent` and `CostEvent` (first-party analytics keyed to admin and student ids) | `prisma/schema.prisma:1187–1245` |
| Child credentials: username, PIN, family id, device sessions | `LearnerCredential`. The page says minors do not have tutor accounts and does not mention child credentials. |
| Browser IndexedDB audio drafts and the upload outbox | The page mentions board recovery copy only. |
| Google sign-in scopes `openid email profile` | `src/auth-options.ts:49` |

**D4. The "being recorded" banner follows the session's capabilities.** `src/app/admin/students/[id]/whiteboard/[whiteboardSessionId]/workspace/WhiteboardWorkspaceClient.tsx:6054`, `:6113`, and `:7035` show "Student session is being recorded by your tutor" even when audio and the whiteboard are both off.

**Fix.** Show the banner only when the frozen capabilities say something is being recorded.

**D5. Tutor signup and family signup record assent to Terms and Privacy.** `src/app/signup/page.tsx` and `src/app/account/signup/page.tsx` have no Terms or Privacy link and no checkbox. Only the footer has the links. Nothing records assent. The Terms' parent-consent representation is never presented to the parent.

**Fix.** Present the current Terms and Privacy at both signups and store the assent (who, which version, when).

**D6. An erasure request has an intake and an alert, so the 30-day promise is kept.** `src/app/privacy/page.tsx` ~350 and `src/app/terms/page.tsx` ~210 promise completion within 30 days. There is no self-serve path. An operator has to read the email and open `/admin/erasure` (`src/lib/erasure/request-erasure-by-admin.ts:20`, 7-day grace). The six-hour cron in `vercel.json` then purges. The clock is manual and unmonitored. A parent self-serve screen stays in Bucket B (Appendix A). The launch path is the email plus the admin tool, and that path needs an intake record and an alert.

**Fix.** Record each request when the email arrives (or when the operator opens it), and alert when a request is inside the window with no completed job.

**D7. Creating a child writes a consent record.** `createChildLearnerAction` in `src/app/account/dashboard/actions.ts:29` creates a learner with no `ConsentRecord`. Start is blocked until a record exists (`consent_missing_*` in `src/lib/scheduling/session-entry.ts:115–117`). The row is still missing at create time, so the parent has not consented by the act of creating the child.

**Fix.** Write the `ConsentRecord` when the parent creates the child, from the choices they just made. Whether that act is enough under COPPA is A2, not this row.

### T0 ops

**O1. Alerting minimum: Vercel errors, cron non-200, relay WSS uptime, and a daily OpenAI ceiling from `CostEvent`.** There are no log drains and no Sentry, Datadog, or similar in app code. OpenAI spend is `CostEvent` rows only. Fly's HTTP check does not page anyone, and it does not run while the machine is stopped. The three crons (transcribe `*/15`, erasure `0 */6`, session-cleanup `7,22,37,52`) are enabled on the promoted deployment. A 401 or 500 is invisible, so orphan transcripts, board purge, and the reaper stop with no page. Lane 4 called this the same class of miss as a night when hermetic tests stayed green while production was broken.

**Fix.** A Vercel error alert, an alert on cron non-200, an HTTPS/WSS check on `wss://wb.mortensenapps.com`, and a daily ceiling over `CostEvent` OpenAI spend. Confirm recent cron 200s in the Vercel logs while wiring the alert. `ERASURE_WORKER_SECRET` is unset; cron auth accepts `CRON_SECRET`, which is set, so that missing name is not a second gap.

**O2. The Neon production branch is protected, and the restore window is longer than six hours.** Project `fancy-tooth-85177003`, branch `production` (`br-shiny-queen-ama6k5x9`), is the default, is not protected, holds about 120MB, and suspends after 300 seconds on 0.25–8 CU in `us-east-1`. `history_retention_seconds` is 21600 (6 hours). The snapshot list is empty. A bad write is unrecoverable after six hours. An unprotected branch can be reset.

**Fix.** Protect the production branch. Raise the restore window or add scheduled snapshots. This is an MCP write and waits on A4.

**O3. After every relay deploy, check that one machine is running.** Fly app `wb-mortensen` has one machine in `iad` (shared-cpu, 256MB), stopped under auto-stop, with auto-start on, `min_machines_running = 0`, and scale count 1. The certificate for `wb.mortensenapps.com` is Issued. Stopped plus a checks warning is scale-to-zero, not a dead certificate. The next `fly deploy` can create a second machine and split rooms again, with no alarm. Rooms are in memory per process (the 2026-12-16 split). The image is release v3 (24 Apr 2026). The Dockerfile pin has not changed. The SHA is not labeled on the image.

**Fix.** After every relay deploy, `fly machines list` and scale back to 1 if a second machine appeared. The uptime check is O1. Removing the single point of failure is R6, which is a different piece of work.

**O4. Decide whether the reaper enforces.** `CONSENT_REAPER_MODE` is unset. The default is `dry_run` (`src/lib/whiteboard/stale-session-reaper.ts:33`). The reaper logs `would_reap` and writes nothing. Abandoned sessions are not ended. Audio and notes then stay until a tutor deletes them or a parent emails.

**Fix.** Andrew chooses enforce or an explicit documented dry-run (A4). Until that choice, the privacy page must keep saying that abandoned sessions are not ended for them (D3).

**O5. `docs/PLATFORM-ASSUMPTIONS.md` §5.2 matches the TURN that is already built.** §4.6 and `docs/LIVE-AV.md` describe Cloudflare TURN mint, otherwise STUN. §5.2 still says there is no TURN. Both `CLOUDFLARE_TURN_*` names exist on production and preview. The code returns null and logs `turn_credentials result=unconfigured` if either value is empty or Cloudflare errors, and the room still opens. Symmetric NAT then fails over to STUN, which looks like "Connecting…". Someone following §5.2 will try to build a path that already exists. Bad credentials look like a client bug.

**Fix.** Rewrite §5.2 to match §4.6. Confirm a live `result=ok` in the logs. Do not copy the token into chat or into the doc.

**O6. One test email and one test SMS from production, and the Gmail connect allowlist is set.** Every SMTP name and all three Twilio names are present on production. `sendSms` returns `{ sent: false }` when any Twilio name is missing. `isEmailConfigured` is host plus user plus password. Delivery can still be broken (bad password, unverified Twilio number) with no alert. `GMAIL_CONNECT_ALLOWLIST` is unset, so every admin may start Gmail-send OAuth. Lane 1's signup-email row is implemented in code (`src/lib/notify-operator-new-signup.ts:34`, called from `src/app/signup/actions.ts:93`) and still depends on this SMTP actually delivering.

**Fix.** Send one test email and one test SMS from production. Set `GMAIL_CONNECT_ALLOWLIST` before any tutor besides Andrew connects Gmail send.

## Andrew-only actions

**A1. Confirm the OpenAI DPA, the no-training setting, and zero data retention.** Nothing in the repo proves a signed DPA or a zero-data-retention approval. Transcripts can include minors. `src/app/privacy/page.tsx` ~250–275 and ~430–433 assert the DPA and no training. The `openai.com/enterprise-privacy` page the copy cites does not cover API retention. Launch, as previously decided, does not wait on the dashboard approval. The page still has to say what retention OpenAI actually applies (the legal lane's figure is about 30 days of abuse monitoring) until the dashboard says otherwise.

**A2. A lawyer answers these before the copy or the consent method is treated as enough.**

| Question | What the code does now |
|---|---|
| Verifiable parental consent under COPPA §312.5 | A signed-in parent toggles switches (`src/app/claim/[token]/setup/ConsentSetupForm.tsx`, `captureMethod: "electronic"`). There is no age gate and no attestation. The legal lane's judgment is that this is likely not a §312.5 method. "Email plus" does not allow disclosure to OpenAI. |
| Right to review and export | Promised at `src/app/privacy/page.tsx` ~461. There is no export or review tool. |
| The consent row kept after deletion | `src/app/privacy/page.tsx` ~354 says the kept record has no name or email. The row is linked to the tombstoned `LearnerProfile` and to the tutor (`ConsentRecord`, `prisma/schema.prisma:1527–1552`). That is pseudonymous. Reword only with the lawyer: "not linked to a name or email we keep" was the lane's suggested direction. |
| Backups and restore windows | The policy declines to quantify them. The live window is O2 (6 hours, no snapshots). |
| The "where silent, the umbrella governs" preamble | Both product pages link the registered `www.` umbrella (privacy ~57 and ~525; terms ~52 and ~289). The preamble can import umbrella claims the product pages already corrected, such as a defined deletion timeframe or a 24-month schedule. The live umbrella was not fetched (UNVERIFIABLE). |

The same conversation should cover COPPA exposure in the 2FA/SMS opt-in, and analytics events about minors. Per-jurisdiction research on recording minors stays Bucket B and is not a code change.

**A3. Google Cloud console redirect URIs for `usemynk.com` and `preview.usemynk.com`.** The code asks Google for three paths. The console list was not visible to the lane. A missing URI breaks sign-in or calendar connect only. Schedule save still works. Gmail and Calendar use the allowlisted request host, not only `NEXTAUTH_URL`.

| Path | Use |
|---|---|
| `/api/auth/callback/google` | NextAuth sign-in (`openid email profile`) |
| `/api/auth/gmail/callback` | `gmail.send` |
| `/api/auth/calendar/callback` | `calendar.events.owned` |

Allow each path on `https://usemynk.com` and on `https://preview.usemynk.com`.

**A4. Go or no-go on two writes.** Neon production protection and a longer restore window (O2) are an MCP write. Reaper `enforce` (O4) changes whether abandoned sessions are ended. Both wait on an explicit go.

**A5. `preview.usemynk.com` points at `feat/org-qol`.** The host is verified and pinned to that branch, which is not an ancestor of master. Production users are unaffected. Anyone treating that host as current master is on the wrong tree. Repoint it when that branch is not the one under test. Preview also has no `NEXTAUTH_URL` (see Later); preview email links use `VERCEL_URL`.

## Before pilots, reliability

These are real-lesson risks. They are separate from the stranger-approval gate. R1 touches the recorder outbox, which is a fragile surface, and needs a design before code.

**R1. End drops audio that has not finished uploading.** `finalizeOutboxAfterEnd` deletes every outbox row (`src/lib/recording/upload-outbox-instance.ts:332`). A late register logs `register_mid_session_skipped_ended` at line 207. The revert that left this behavior is `2a5298e3`. On a bad network the recording and the notes source disappear. There is no recovery screen. Rows do survive ordinary navigation (`src/lib/recording/upload-outbox.ts:206`); End is the drop. This is W1-SHIP-B-FINALIZE.

**Fix.** Design first. The outcome is: audio accepted into the outbox before End is still uploaded after End, and the tutor can see that it is pending.

**R2. A "password changed" email.** Reset mail exists (`src/app/api/auth/account-holder/forgot-password/route.ts`). After a successful reset the account holder is not told. Lane 1 left this open on purpose; the existing-email signup redirect is a different, closed row.

**Fix.** Send a notice to the account email when a password change commits.

**R3. Unplugging the mic is detected.** There is no `track.onended` handler in `src/hooks/useAudioRecorder.ts`. User-initiated `replaceTrack` (`src/lib/av/peer-mesh.ts:1334`) is a different path. An unplug keeps recording silence. There is no banner and no auto-pause. The silent-first-mic test (`src/lib/av/__tests__/mic-first-acquire.test.ts:297`) is Jest and is not a device unplug.

**Fix.** On `track.onended`, stop treating the track as live audio, and surface that to the tutor.

**R4. A real-preview lesson is a nightly gate.** Hermetic tests can stay green while production is broken (lane 4). The pilot smoke book exists (`docs/handoff/PILOT-RELEASE-SMOKE.md`) and Andrew's pass was still outstanding as of the 2026-12-14 state notes (lane 1). Overnight real-preview lessons are already how relay splits and the notes canary were caught (`docs/BACKLOG.md`).

**Fix.** Run one real-preview lesson every night and fail the gate when that lesson does not complete (join, audio, notes).

**R5. Investigate the notes canary drop.** The four lanes did not re-open the runs. `docs/BACKLOG.md` records that in 2 of about 25 real-preview lessons the canary word "Zanzibar" was still missing after 300 seconds (A-8 overnight, and relay1 run-5). The open question is whether transcription dropped it or the notes model omitted it. The run evidence is in `%TEMP%\tn-presence-ab\A-8` and `%TEMP%\tn-relay1\run-5`. The nearest lane-1 note is a different flake: `recordings.count` under SMOKE-NOTES-1, left in Bucket B, while the form itself stays mounted (`src/components/whiteboard/TutorNotesSection.tsx:555`).

**Fix.** Determine which stage dropped the canary, then fix that stage. This is an investigation, not a copy change.

**R6. The relay is a single point of failure.** One machine means a crash, restart, or deploy drops every live lesson at once. Lane 1 called this the largest live-lesson risk that is not in the July table, and it is the subject of tip commit `f7d22110`. The plan is already in `docs/BACKLOG.md` (Bucket B, 2026-12-16): load-test a staging copy, make the client recover when the peer is gone, then decide on a shared socket.io adapter or a managed service. O3 is only the "do not accidentally run two machines" check. It does not remove the single point of failure.

## Later

Everything else the lanes found. Items already in the lists above are not repeated here.

### Security leftovers

| Id | Finding | Evidence | Fix when it is picked up |
|---|---|---|---|
| L2 | Tutor login timing reveals which emails exist | The tutor `authorize` path skips bcrypt for unknown emails. Account-holder login already runs a dummy compare. | Dummy compare on the unknown-email path. |
| L3 | Email enumeration, and a disagreement with lane 1 | Lane 2: `resolveVerifiedOrgOwner` is an oracle, and the signup redirect differs for existing and new emails. Lane 1 marks existing-email signup takeover DONE because `src/app/signup/actions.ts:59` uses the same redirect, with `src/__tests__/identity/cross-realm-email.test.ts:69`. | Tie-break those two claims before treating either as closed. |
| L4 | Google sign-in does not check `email_verified` | Lane 2, no deeper file:line | Require `email_verified` on the Google profile. |
| L5 | CSP is weak | `script-src` has `'unsafe-inline'` and `'unsafe-eval'`. No `object-src`, `base-uri`, or `form-action`. `*.public.blob.vercel-storage.com` in `connect-src` allows exfiltration to any attacker-owned blob store. | Tighten those directives. Related to S7. |
| L6 | Account-holder signup pre-hijack | Registering someone else's email sets a password the attacker knows. The verify link then activates it. | Bind verify to a proof the inbox owner started the signup, or do not keep the attacker's password. |
| L7 | Relay join is the room id only | `join-room` takes the room id. A stranger who learns the session UUID gets ciphertext only (AES-GCM) and can flood the room. | Gate join with a signed token. Distinct from R6. |
| — | Unread surface | Lane 2 did not fully review admin settings pages, erasure internals, or `/s/*` render components. | A later pass on those three. |

Lane 2's verified-safe list is in Appendix B. Those items are not work.

### Legal and disclosure leftovers

| Finding | Evidence | Note |
|---|---|---|
| Rate-limit and IP data are not disclosed | Lane 3, no file:line beyond the privacy page | Add them when D3 is edited. |
| The share-wall bypass is still in code | `src/lib/share-access-scope.ts:64–68` and `:117–122`. The wall is off when `NOTES_AUTH_WALL` is `"false"` or `"0"`. An anonymous-grace path remains. | Production is on (header). Removing the bypass is optional hardening. |
| Blob region is unverified | Privacy ~131–134, ~261–263, ~314 say US-region Blob, and the same for Neon and Vercel. | Lane 4 confirmed Neon `us-east-1` and Vercel functions in `iad1`. Blob region is still a dashboard check. |
| Recording minors, per jurisdiction | Lane 1 moved this to Bucket B. Pages say what the app does until counsel. | Counsel, with A2. |
| Parent self-serve erasure screen | Admin tool `src/app/admin/erasure/ErasureAdminClient.tsx:188`. Lane 1 moved the screen to Bucket B. | D6 is the intake and the alert. The screen is later. |
| Umbrella text | Not fetched. Product `/privacy` and `/terms` match the C8 honesty work. | A2. |

### Lesson and product leftovers

| Finding | Evidence |
|---|---|
| A hard kill loses up to five seconds of audio | `DRAFT_TIMESLICE_MS = 5000` at `src/lib/recording/recording-draft-store.ts:23` (`84cb0eed`). `pagehide` checkpoints at `src/hooks/useAudioRecorder.ts:836` (`4efa5d2c`). A kill that skips both loses that slice. iOS may not fire the timeslice (Bucket B). |
| Failed uploads have no stuck state and no Retry | Cap 50, status `failed`, `src/lib/recording/upload-outbox.ts:206`. W1-SHIP-B-STUCK. |
| Strokes in the armed window of a new solo session are not saved | First start keeps the armed gate. `src/__tests__/recording/wb-capture-gate.test.ts:110` expects `false`. SMOKE-BLOCK-5. Reopen of an already-started session is fixed (`src/lib/recording/session-capabilities.ts:202`). |
| Replay can still jump to the end on hardware, and pause-during-load can auto-play | Chromium starts at 0, including ~0.5s clips (`tests/integration/wb-replay-start-position.spec.ts:2`, `ad03beac`, `441f5700`). SMOKE-UX-1. Pause-during-load auto-play is Bucket B. |
| Real iPhone call behavior is a Playwright gap | Surrogate `tests/integration/wb-av-mesh.spec.ts:1709` (Pixel 7 and iPhone 13 profile on Chromium). Playwright WebKit on Windows has no WebRTC. |
| Client audio-consent gates were not re-proven | Server refusal is `src/lib/recording/upload-outbox-instance.ts:212`. The old "client IDB/upload gates are shallow" note was not closed again. |
| An empty outbox IDB store can crash End | Still a `fixme` on `wb-review-overlay-3paths`. No self-heal. WS-T-9. Lane 1 said after income. |
| A camera switch already queued can flash until `getUserMedia` returns | `src/hooks/useLiveAV.ts:3373`. B11 release itself is done (`e4fe9a17`, `13aa5d41`). |
| The server accepts a wrapped end-before-start span | `src/lib/schedule/planned-end-time.ts:29` wraps to the next day. The UI confirms over 4 hours (`src/components/admin/schedule/CreateSessionDialog.tsx:162`). Confirm is client-side. |
| The public feedback form is still the thin one | Type, optional email, one 10k message, honeypot, 5/hour: `src/app/feedback/page.tsx:123`, `src/app/feedback/actions.ts:16`. Phase 1 was `9e2597c7`. Andrew's 2026-10-11 bar asked for stronger anti-spam and richer bug fields. |
| Notes accuracy eval has no recorded passing run | Abstain prompt `src/lib/recording/notes-reduce-config.ts:13`. Script `eval:notes-abstain` in `package.json`. The flywheel is not built. Distinct from R5. |
| `recordings.count` flake | Bucket B under SMOKE-NOTES-1. The form-visibility bug is fixed. |
| No signed-off "every sync action" checklist | Specs exist (`wb-sync-text`, `wb-sync-shapes`, `wb-sync-laser`, `wb-sync-transform`; delete batch `27a331a6`). Laser contrast was later fixed (`#c96a50`). Gate A5. |
| Ghost stroke after erase plus a graph edit | Separate P2. Student undo/redo itself is done (`tests/integration/wb-student-apply-race.spec.ts:355`). |
| Post-apply asset-URL flush | Low priority, Bucket note under student image/PDF sync. |
| C7-rest | Deduping forked consent copy. Bucket B. C7-min UI copy is done (`623a366b`). |
| Spanish `/limits` | Roadmap only (`src/lib/known-issues-roadmap-content.ts:26`). The English page exists (`src/app/limits/page.tsx:14`). |
| Org spring-forward cap offset | Bucket B (`startOfZonedDay`). Create-time timezone is done (`c040063c`, `src/lib/org-scope.ts:398`). |
| Student-detail declutter from the 2026-10-05 notes | Not built. The Start-reason P0 is done. |
| Signup pagination and invite links | Deferred. Curated signup itself is done (`99da0111`, `c8d613ca`). Open signup is not the launch shape. |
| SMS 2FA | The chooser disables itself (`src/app/admin/settings/2fa/TwoFactorMethodChooserCards.tsx:127`). Waits on A2P. Email OTP is in (`501e4be7`). TOTP code exists. |
| Calendar beyond one-way Google write | Write exists (`src/lib/calendar/google-calendar-write.ts:88`). Apple ICS on a real device is open. New OAuth scopes need their own verification. Two-way sync and CalDAV are Bucket C. |
| Pen test | Static gate is on (`.github/workflows/security.yml:8`, `29a39bcc`) and does not call a deployed site. AI pen test is inconclusive (`docs/security/ai-pentest-2026-11-18.md`). A human pen test is Bucket C. |
| Product events stop at the tutor funnel | Kinds are signup, login, approved, waitlist, session created/started/ended (`prisma/schema.prisma:40`, `3e9cccf4`). No COPPA-path events. Error tracking and an operator funnel are Bucket B. Disclosure of the tables that exist is D3. |
| npm audit was not re-run at this tip | Overrides through `35b3e746` in `package.json:111`. The gate script exists. Medium findings are Bucket B. The launch bar is high/critical only. |
| The full master gate was not re-run at this tip | Last recorded green gate in the state doc is `76752f64`. `test:identity-e2e` is now part of the master tier. |
| Sarah's test students | No purge commit. Operator cleanup. Not a stranger-signup bug. |

### Ops leftovers

| Finding | Evidence | Fix when it is picked up |
|---|---|---|
| Two production hosts were not readable | `NEXTAUTH_URL` and `WHITEBOARD_SYNC_URL` are set and encrypted. A wrong sync URL would not show up in a name check. | Read the two hosts in the dashboard. Do not paste them into chat. |
| Preview has no `NEXTAUTH_URL` | Docs §5.5 say preview `NEXTAUTH_URL` is `https://tutoring-notes.vercel.app`. It is unset. Preview email links use `VERCEL_URL`. | Set it on purpose. Repointing the alias is A5. |
| Production database pooler | `pooler_enabled` is false on the branch. Whether `DATABASE_URL` uses the pooler host was not read. | Point production `DATABASE_URL` at the pooler host if it does not already. Unpooled serverless connections can exhaust under load. |
| Relay image has no SHA label | Release v3, 24 Apr 2026. The Dockerfile pin is the only relay commit, same day. | Label the image so a later deploy can be checked against a SHA. |
| Stay on Vercel Pro | Team plan is pro, functions in `iad1`, fluid on. Hobby would cap long transcribe and cleanup at 60 seconds. | Keep Pro. `maxDuration = 300` depends on it. |
| Neon spend is fine | Live branches are production and `preview-dev` (last reset 26 Aug, still used). `pen-testing` is archived. Compute-unit-seconds fell from about 1.16M in August to about 9k in November. December active time so far was about 5.6 hours. | None. Spend stays low while crons stay at 15 minutes and computes suspend. |

## Appendix A — Lane 1, must-do versus master

Lane 1 read git master `f7d22110` (code, tests, and commit messages) and ran no tests. `docs/handoff/LAUNCH-STATE.md` is frozen at 2026-11-17 and is wrong for this tip: `feat/org-qol` is already merged (`f2f92b08`), and consent C7-min and C8 are on master. The July MUST table was never updated after that, so several rows it leaves blank are already fixed, and a few it marks done are not. **CONTRADICTION** means the doc status and the code disagree. Production deploy was not checked by this lane; lane 4 checked it afterward (Appendix D).

The table is the reconciliation source for the MUST table in `docs/BACKLOG.md`. It is the lane's wording.

| id | doc status | verified status | evidence | what's left |
|---|---|---|---|---|
| **Bucket A — release shape** | | | | |
| org-qol + both hotfixes | Bucket A blocking | **DONE** | `f2f92b08`; transcript `10f8f1ff`; apply-race `014ae4cb` | Nothing in git. Production deploy was not checked. |
| C8 privacy/terms honesty | Bucket A; LAUNCH-STATE says not started **CONTRADICTION** | **DONE** | `96978496`; `707a1233`; `tests/visual/legal-honesty.spec.ts:24` | Lawyer questions moved to Bucket B. |
| C7-min UI copy | Bucket A; LAUNCH-STATE says remaining **CONTRADICTION** | **DONE** | `623a366b` | C7-rest (deduping forked copy) is Bucket B. |
| Public `/limits` | Bucket A | **DONE** | `src/app/limits/page.tsx:14`; English-only in `src/lib/known-issues-roadmap-content.ts:26` | Spanish stays roadmap-only. |
| Clear Start-blocked reason | Bucket A | **DONE** | `tests/integration/admin-student-detail-stage6.spec.ts:286`; `tests/integration/consent-entry.spec.ts:1615` | Nothing for the reason string. |
| Signup email to Andrew | Bucket A | **DONE** (code) | `src/lib/notify-operator-new-signup.ts:34`; called from `src/app/signup/actions.ts:93` | Delivery depends on SMTP in the deployed env. Not re-checked here. |
| Email 2FA only if mail can send | Bucket A | **DONE** | `f776793c`; `src/__tests__/identity/email-otp-enrollment-unavailable.test.ts:1` | SMS stays off until A2P. |
| Org timezone on create | Bucket A | **DONE** | `c040063c`; `src/lib/org-scope.ts:398` | Spring-forward cap offset is Bucket B (`startOfZonedDay`). |
| W7 polish | Bucket A; LAUNCH-STATE says not started **CONTRADICTION** | **DONE** | `c040063c`; remove confirm `tests/integration/identity/org-staff-invite.spec.ts:434` | Instructor can still open any org learner's page (Bucket B). |
| In-person Open room when online is off | Bucket A (was a failing test) | **DONE** (test exists) | `tests/integration/wb-org-booking.spec.ts:653` | Not re-run this audit. |
| Operator setup runbook | Bucket A | **DONE** | `docs/handoff/ORG-SETUP-RUNBOOK.md` | — |
| Static security gate | Bucket A | **DONE** | `29a39bcc`; `.github/workflows/security.yml:8` | Does not call a deployed site. AI pen test is Bucket B and inconclusive. |
| npm audit high/critical | Bucket A "criticals remaining" | **PARTIAL** | Overrides through `35b3e746` in `package.json:111`. Gate script exists. | Not re-run at `f7d22110`. Medium findings are Bucket B. |
| Full master gate | Bucket A | **PARTIAL** | Last recorded green gate is `76752f64` (state doc). Tip is later test/docs commits. | Not re-run here. `test:identity-e2e` is now in the master tier. |
| One human smoke book | Bucket A | **PARTIAL** | `docs/handoff/PILOT-RELEASE-SMOKE.md` exists | Andrew's pass was still outstanding as of the 2026-12-14 state notes. |
| **Recording and lifecycle** | | | | |
| B11 camera/mic release | MUST unmarked; freshness says landed | **DONE** **CONTRADICTION** (table looks open) | `e4fe9a17`, `13aa5d41`; `src/hooks/useLiveAV.ts:3373`; `src/__tests__/dom/useLiveAV.dom.test.tsx:2537` | A switch already queued can flash the camera until `getUserMedia` returns. |
| beforeunload mid-recording | MUST DONE | **DONE** | `src/app/.../WhiteboardWorkspaceClient.tsx:3448`; `src/__tests__/dom/ws-u-copy.dom.test.tsx:687` | — |
| Hot-swap mic `track.onended` | MUST unmarked; Bucket B | **OPEN** | No `onended` in `src/hooks/useAudioRecorder.ts`. User-initiated `replaceTrack` is a different path (`src/lib/av/peer-mesh.ts:1334`). | Unplug keeps recording silence. No banner, no auto-pause. |
| In-progress segment on crash | MUST unmarked; §3 says memory-only **CONTRADICTION** | **PARTIAL** | `src/lib/recording/recording-draft-store.ts:23` (`DRAFT_TIMESLICE_MS = 5000`); `84cb0eed` | A kill loses up to one 5s slice. iOS may not fire timeslice (Bucket B). |
| PRESARAH-1 always-on | MUST DONE; §1 still says remainder **CONTRADICTION** | **DONE** | `workspace/page.tsx` `initialUserWantsRecording={true}` | `userWantsRecording` state remains, initialized on. No intent toggle. |
| recording-end-to-end | MUST DONE | **DONE** | `tests/integration/recording-end-to-end.spec.ts:21` | — |
| recording-resilience | MUST DONE | **DONE** | `tests/integration/recording-resilience.spec.ts:225` | — |
| SMOKE-AUDIO-1 silent first mic | MUST DONE | **DONE** | `src/lib/av/__tests__/mic-first-acquire.test.ts:297` | Jest, not a device unplug. |
| SMOKE-END-WINDDOWN | MUST DONE | **DONE** | `e58e0826`; `tests/integration/wb-end-winddown.spec.ts:2` | Hardware verify was the old remainder. |
| Upload-failure blob persistence | MUST DONE | **DONE** for navigation | Outbox rows live in IndexedDB until finalize (`src/lib/recording/upload-outbox.ts:206`) | End still deletes un-uploaded rows. That is W1-SHIP-B-FINALIZE. |
| W1-SHIP-B-FINALIZE | MUST unmarked; Bucket B | **OPEN** | Revert `2a5298e3`. `finalizeOutboxAfterEnd` deletes every row: `src/lib/recording/upload-outbox-instance.ts:332`. Late register logs `register_mid_session_skipped_ended` at line 207. | Audio not uploaded by End is dropped. No recovery UI. |
| W1-SHIP-B-STUCK | MUST unmarked; Bucket B | **OPEN** | Cap is 50, status `failed`: `src/lib/recording/upload-outbox.ts:206` | No `stuck` state and no Retry UI. |
| WS-B tab-kill audio | MUST unmarked; §1 says fixed | **DONE** **CONTRADICTION** (MUST table) | `6ab7791f`; `0901d836`; `tests/integration/wb-recording-draft-recovery.spec.ts` | Un-uploaded rows at End still dropped. |
| WS-G server concat | MUST DONE | **DONE** | `src/lib/recording/concat-audio.ts:123` | Concat skips above its segment cap and keeps multi-segment replay. |
| WS-N-PAGEHIDE | MUST unmarked; §3 says still open **CONTRADICTION** | **PARTIAL** | `4efa5d2c`; `src/hooks/useAudioRecorder.ts:836` | pagehide checkpoints. A kill that skips pagehide loses up to 5s. |
| WS-N5 reopen stroke capture | MUST unmarked | **DONE** **CONTRADICTION** | `6ab7791f`; `src/lib/recording/session-capabilities.ts:202`; `tests/integration/wb-reopen-stroke-capture.spec.ts:42` | First-start armed window is SMOKE-BLOCK-5, still open. |
| **Notes and AI** | | | | |
| Map/reduce accuracy + eval harness | MUST unmarked | **PARTIAL** | Abstain prompt `src/lib/recording/notes-reduce-config.ts:13`; script `eval:notes-abstain` in `package.json` | No recorded passing eval run. Accuracy flywheel not built. |
| SMOKE-NOTES-1 form stays visible | MUST unmarked | **DONE** | Fields stay mounted while generating: `src/components/whiteboard/TutorNotesSection.tsx:555`; `tests/integration/wb-notes-shimmer.spec.ts` | `recordings.count` flake is Bucket B, not the form bug. |
| SMOKE-NOTES-3 fabricate on chat | MUST unmarked; §1 not updated | **DONE** **CONTRADICTION** | `fdf2c23b`; `769c3d9f`; `src/__tests__/recording/notes-worker.test.ts:400`; `tests/integration/wb-notes-silent-empty.spec.ts:95` | Teaching-note quality is the eval row, not this bug. |
| WS-K fold note during session | MUST unmarked | **DONE** | `processLiveReduceJob` in `src/lib/recording/notes-worker.ts:140`; `src/__tests__/recording/live-reduce.test.ts:172` | End still reduces the tail. |
| **Whiteboard, sync, replay** | | | | |
| AV-REFRESH-LOSS | MUST unmarked; Bucket A | **DONE** **CONTRADICTION** | `e4fe9a17`; `tests/integration/wb-av-mesh.spec.ts:1566` | Real Safari refresh is still hardware. |
| Gate A2 waiting room | MUST DONE | **DONE** | Waiting-room specs under `tests/integration/` (presence/consent). | — |
| Gate A5 sync matrix | MUST unmarked; Bucket A | **PARTIAL** | Specs: `wb-sync-text`, `wb-sync-shapes`, `wb-sync-laser`, `wb-sync-transform`; delete batch `27a331a6` | No signed-off "every action" checklist. Laser contrast later fixed (`#c96a50`). |
| Gate A6 replay fidelity | MUST unmarked | **PARTIAL** | Multi-segment seek `tests/integration/wb-replay-scrub-seek.spec.ts:452` | End-jump hardware gap (SMOKE-UX-1). Pause-during-load can still auto-play (Bucket B). |
| Hide replay pauses audio | MUST DONE | **DONE** | `src/components/whiteboard/replay/WhiteboardReplayInFrame.tsx:127` calls `pause()` | — |
| In-person waiting-room consent | MUST DONE | **DONE** | `tests/integration/wb-in-person-audio-start.spec.ts:5` | — |
| PDF stroke bleed | MUST DONE | **DONE** | `b8f786c8`; `tests/integration/wb-e5-pdf-board-stroke-bleed-initial-board.spec.ts` | Watch-only. |
| Replay scrub drag | MUST DONE | **DONE** | `tests/integration/wb-replay-scrub-seek.spec.ts` | — |
| SMOKE-BLOCK-5 solo armed strokes | MUST unmarked; Bucket B | **OPEN** | First start keeps the armed gate: `src/__tests__/recording/wb-capture-gate.test.ts:110` expects `false` | Strokes drawn before the first participant on a new solo/live session are not captured. Reopen is fixed. |
| SMOKE-UX-1 end jump | MUST: short clips fixed; jump is a gap. Bucket A | **PARTIAL** | `ad03beac`; `441f5700`; `tests/integration/wb-replay-start-position.spec.ts:2` | Chromium starts at 0, including ~0.5s clips. A real replay that jumps is still a hardware gap. |
| SSG-3 / A6-1 proportional seek | MUST DONE; §1 still says REAL-FAIL **CONTRADICTION** | **DONE** | `tests/integration/wb-replay-scrub-seek.spec.ts:452` | — |
| Student images/PDF sync | MUST DONE | **DONE** | `tests/integration/wb-student-apply-overlap.spec.ts:198` | Post-apply asset-URL flush gap is low priority (Bucket note). |
| "Loading scene…" stuck | MUST DONE | **DONE** | `tests/integration/view-whiteboard-new-replay.spec.ts:146` | — |
| Exit → rejoin presence | MUST DONE | **DONE** for media rebuild | `tests/integration/wb-av-mesh.spec.ts:1523` | Real Safari/Android still hardware. |
| Student undo/redo | MUST unmarked; §4 still "non-functional" **CONTRADICTION** | **DONE** | `tests/integration/wb-student-apply-race.spec.ts:355` (T5a) | Ghost stroke after erase+graph edit is a separate P2. |
| Unclaimed workspace redirect | MUST DONE / obsolete | **OBSOLETE** | Entry is the consent/claim gate, not that redirect. | — |
| view-whiteboard-new-replay | MUST DONE | **DONE** | `tests/integration/view-whiteboard-new-replay.spec.ts` | — |
| wb-replay-scrub-seek ×3 | MUST DONE | **DONE** | `tests/integration/wb-replay-scrub-seek.spec.ts` | — |
| WS-T-8 replay CTA vs count 0 | MUST DONE | **DONE** | `tests/integration/wb-review-overlay-3paths.spec.ts:5` | — |
| WS-T-9 gate-only IDB crash | MUST unmarked; Bucket C | **OPEN** | Still described as a `fixme` on `wb-review-overlay-3paths`. No self-heal in product code. | Empty outbox IDB store can crash End. After income. |
| **Live A/V** | | | | |
| BUG-8 reconnect transport | MUST unmarked; §1 says pending merge **CONTRADICTION** | **DONE** | `e4fe9a17`; `5dc3385f`; `tests/integration/wb-av-mesh.spec.ts:1523` | Hardware Safari/Android. |
| Phone student A/V | MUST unmarked | **PARTIAL** | Surrogate `tests/integration/wb-av-mesh.spec.ts:1709` (Pixel 7 and iPhone 13 profile on Chromium) | Playwright WebKit on Windows has no WebRTC. Real iOS Safari is a PLAYWRIGHT-GAP. |
| SMOKE-BLOCK-1 Start dead | MUST unmarked; §1 says pending merge **CONTRADICTION** | **DONE** | `e4fe9a17`; `wb-av-mesh.spec.ts` test title "SMOKE-BLOCK-1: connectionState stuck on connecting…" | — |
| WS-I-PRESTART-MUTE | MUST unmarked; §3 says shipped | **DONE** **CONTRADICTION** | `src/lib/mic-recorder-audio.ts:384`; `src/__tests__/dom/WhiteboardWorkspaceClient.av-mount.dom.test.tsx:702` | — |
| **Consent, COPPA, erasure** | | | | |
| allowWhiteboardRecording enforced | MUST DONE; §6 says replay-only **CONTRADICTION** | **DONE** | Board purge when off: `src/lib/whiteboard/board-purge.ts:67`; `tests/integration/wb-consent-board-purge.spec.ts` | — |
| assertEffectiveConsent no-snapshot pass | MUST DONE | **DONE** | Consent wave fail-closed at Start (`consent-entry.spec.ts`) | — |
| CH-SMOKE consent/erasure Playwright | MUST DONE | **DONE** | Erasure admin + consent Playwright (`wb-consent-*`, erasure integration tests) | — |
| CLIENT-AUDIO-CONSENT-GATE | MUST DONE; §1 says shallow remainder | **PARTIAL** | Server refusal `src/lib/recording/upload-outbox-instance.ts:212` | Old "client IDB/upload gates are shallow" note was not re-proven closed. |
| Consent modal removal | MUST DONE | **DONE** | Andrew 2026-11-17: frozen settings at Start are the consent. No popup. | — |
| CONSENT-COLLECTION-COMPLETENESS | MUST DONE | **DONE** | Consent record required before Start (`consent_missing_*`) | — |
| CONSENT-HONESTY blocker | MUST unmarked; §6 still "awaiting sign-off" **CONTRADICTION** | **DONE** | Closed with the modal decision and C8. | — |
| createChildLearnerAction | MUST DONE **CONTRADICTION** | **PARTIAL** | `src/app/account/dashboard/actions.ts:29` still creates a learner with no `ConsentRecord` | Start is blocked until a record exists. The row is not written at create. |
| Erasure self-serve + CRITICAL_ACTION | MUST unmarked | **MOVED** Bucket B | Admin tool `src/app/admin/erasure/ErasureAdminClient.tsx:188`. Email process in `src/app/privacy/page.tsx` and `src/app/terms/page.tsx:210` (30 days). | No parent self-serve screen. |
| Essentials-vs-optional tiers | MUST DONE; §6 says awaiting **CONTRADICTION** | **DONE** | Ratified 2026-11-17. `CONSENT_SWITCHES` kept. | — |
| LIVE-SESSION-CONSENT-COPY | MUST unmarked; §6 says copy shipped | **DONE** | `9165a95d`; C7 `623a366b` | Hardware copy check only. |
| LIVE-SESSION-START-AFFORDANCE | MUST DONE; §6 says Start still shows **CONTRADICTION** | **DONE** | Start disabled with `data-entry-reason` (`admin-student-detail-stage6.spec.ts:286`) | — |
| Non-technical tombstone copy | MUST DONE | **DONE** | Deletion card copy is in the student page (stage 6). | — |
| Parent self-serve erasure | MUST unmarked | **MOVED** Bucket B | Same as the erasure row. | Email request + admin tool is the launch path. |
| Sarah test-student purge | MUST unmarked; Bucket B | **OPEN** (ops) | No purge commit found. | Operator cleanup of pilot test students. Not a stranger-signup bug. |
| **Legal** | | | | |
| Audio recording of minors | MUST unmarked | **MOVED** Bucket B | Launch decision: lawyer when the site pays; until then pages say what the app does. | Per-jurisdiction research. |
| CONSENT-LEGAL-CONSULT | MUST unmarked | **MOVED** Bucket B | Questions live in `docs/LEGAL-SYNC.md`. | Counsel, not code. |
| OpenAI vendor checklist | MUST unmarked; Andrew action | **OPEN** (ops) | No ZDR proof in the repo. Launch does not wait. | Confirm no-training and apply for zero data retention in the OpenAI dashboard. |
| PII / privacy before public launch | MUST unmarked | **DONE** for honesty | C8 + `tests/visual/legal-honesty.spec.ts` | Counsel review is the Bucket B item. |
| SEC-POLICY-TRUTH retention enforcement | MUST unmarked | **PARTIAL** | Honest "no general retention schedule": `legal-honesty.spec.ts:33`. Board-off purge is real. Reaper defaults to dry_run: `src/lib/whiteboard/stale-session-reaper.ts:33`. | Audio, transcripts, and notes stay until the tutor deletes them or a parent emails. Reaper does not end abandoned sessions until Andrew turns on `enforce`. |
| Umbrella + product §312.10 | MUST unmarked | **PARTIAL** | Product `/privacy` and `/terms` match C8. | mortensenapps.com umbrella was not re-fetched this pass. |
| **Auth and security** | | | | |
| Notify on password reset | MUST unmarked; Bucket B | **OPEN** | Reset mail exists (`src/app/api/auth/account-holder/forgot-password/route.ts`). No "your password was changed" send. | Account holder is not told after a successful reset. |
| Existing-email signup takeover | MUST DONE | **DONE** | Same redirect for existing emails: `src/app/signup/actions.ts:59`; `src/__tests__/identity/cross-realm-email.test.ts:69` | The notify-on-reset half is the row above. |
| Resend on usemynk.com | MUST unmarked | **PARTIAL** | Mail goes through platform SMTP (`673c54f3`, `src/lib/email.ts`), not a Resend-specific module. | Provider/DNS is an ops fact. Code can send when SMTP env is set. |
| Gate B2 consent lattice | MUST DONE | **DONE** | Claim privacy card `src/app/claim/[token]/setup/page.tsx:133`; `src/__tests__/identity/consent-b2.test.ts` | — |
| npm audit Tier B | MUST unmarked | **MOVED** Bucket B | Launch bar is high/critical only. | Medium advisories. |
| `/api/test/whiteboard/*` gate | MUST DONE | **DONE** | `src/lib/playwright-test-route.ts:4` 404s in production even if the secret leaks; empty secret is 401. `src/__tests__/playwright-test-route.test.ts` | — |
| VERIFY-ACCT-1 | MUST DONE | **DONE** with an accepted gap | Jest cross-realm surrogate. Google OAuth round-trip remains a PLAYWRIGHT-GAP in the MUST text. | — |
| WB-ADULT-JOIN B2/B3/B4 | MUST unmarked; Bucket B still lists B4; "Go over soon" says PIN card not built **CONTRADICTION** | **DONE** | Create toggle `src/components/admin/AddStudentForm.tsx:23`. PIN card only for children: `src/app/claim/[token]/setup/page.tsx:177`. | Claim email SameSite is handled by `/auth/verify-done` (`src/app/auth/verify-done/route.ts:7`). "Go over soon" is stale. |
| SEC-TUTOR-ADD-CAP | MUST DONE "superseded, cap not built" **CONTRADICTION** | **DONE** (cap is built) | 20/day with a row lock: `src/app/admin/students/actions.ts:37` and `:149`. Test `src/__tests__/admin/tutor-security-must.integration.test.ts:132`. | The 10-per-15-min burst limiter is in-memory (`src/lib/rate-limit.ts:2`) and resets on cold start. |
| SEC-ROSTER-HANDLE-ENUM | MUST DONE "deferred" **CONTRADICTION** | **DONE** (oracle removed) | `resolveChildRosterIdentifier` stores the label and does not look up a family: `src/app/admin/students/actions.ts:54` | — |
| WB-SESSION-MAX-DURATION | MUST unmarked; Bucket B | **PARTIAL** | End-before-start still wraps to the next day: `src/lib/schedule/planned-end-time.ts:29`. UI asks to confirm over 4 hours: `src/components/admin/schedule/CreateSessionDialog.tsx:162`; `src/__tests__/schedule/planned-end-time.test.ts:46`. | Server still accepts the wrapped span. Confirm is client-side. |
| WB-PARENT-JOIN-AS-CHILD | MUST DONE | **DONE** | Parent-mode username returns the same 401: `df798123`; `src/__tests__/identity/learner-login-disabled-credential.test.ts:151` | — |
| FEEDBACK-BUG-BEFORE-PILOTS | MUST unmarked | **OPEN** | Still type + optional email + one 10k message, honeypot, 5/hour: `src/app/feedback/page.tsx:123`; `src/app/feedback/actions.ts:16`. Phase 1 was `9e2597c7`. | Andrew's bar was stronger anti-spam and richer bug fields than that. |
| **AGENTS.md priorities 1–7** (sequencing superseded 2026-11-17; BACKLOG buckets win) | | | | |
| 1 External Google | AGENTS: in progress. BACKLOG: write/ICS approved 2026-09-29 | **PARTIAL** | `src/lib/calendar/google-calendar-write.ts:88` | Apple ICS on a real device. New OAuth scopes need their own verification. Two-way sync is Bucket C. |
| 2 Student-detail Start/consent/claim | AGENTS: shipped `f08d56b5`, remainders listed | **DONE** for the P0 | `f08d56b5` plus the Start-reason tests above | Page declutter from the 2026-10-05 notes is a different item and is not built. |
| 3 Tutor signup | AGENTS: shipped, pagination/invites deferred | **DONE** for curated signup | `99da0111`, `c8d613ca`; approval required before adding learners (`actions.ts:85`) | Open signup is not the launch shape. Pagination and invite links stay deferred. |
| 4 2FA | AGENTS: email first, SMS later, TOTP upgrade | **PARTIAL** | Email OTP `501e4be7`. SMS chooser disables itself: `src/app/admin/settings/2fa/TwoFactorMethodChooserCards.tsx:127`. TOTP code exists. | SMS waits on A2P. |
| 5 Scheduling | AGENTS: CRUD + Google write shipped | **PARTIAL** | `1bbd9216`; Google insert above | Two-way sync and Apple CalDAV are Bucket C. |
| 6 Security for strangers | AGENTS: audit + pen test | **PARTIAL** | Static gate is on (row above). Caps and the roster oracle are closed in code. | Pen test inconclusive (`docs/security/ai-pentest-2026-11-18.md`). Human pen test is Bucket C. |
| 7 Instrumentation | AGENTS: chunk 1 shipped, COPPA events missing | **PARTIAL** | `3e9cccf4`. Kinds are only signup, login, approved, waitlist, session created/started/ended: `prisma/schema.prisma:40` | No COPPA-path events. Error tracking and an operator funnel are Bucket B. |

### A.2 What lane 1 still called open, for tutors and families besides Sarah

Lane 1 ranked these itself. The last column is where this note put them.

| Lane 1 item | Evidence in that ranking | Where |
|---|---|---|
| No "password was changed" email | Reset link works. The account holder is not told when the password changes. | R2 |
| OpenAI retention is a dashboard action | No repo proof. Launch does not wait. Transcripts can include minors. | A1 |
| Abandoned sessions are not ended | Reaper logs `would_reap` until `CONSENT_REAPER_MODE=enforce`. 30-day email process is documented. No parent self-serve delete. | O4, D6 |
| Login and create-student burst limits are in process memory | They reset on cold start. The 20-students-per-day cap is durable. The learner PIN lock is durable. | S5 |
| End drops audio that has not finished uploading | W1-SHIP-B-FINALIZE. Bad network drops the recording and the notes source. No recovery screen. | R1 |
| The relay is one machine | A crash, restart, or deploy drops every live lesson. Subject of tip `f7d22110`. Largest live-lesson risk absent from the July table. | R6, O3 |
| Unplugging the mic does not stop the recorder | Silent track. `track.onended` is not wired. | R3 |
| A hard kill loses up to five seconds | More if the browser never fires the timeslice. | Later |
| Armed-window strokes on a brand-new solo session are not saved | SMOKE-BLOCK-5. Reopen is fixed. | Later |
| Real iPhone call behavior and a replay that jumps to the end are not proven here | Chromium tests pass. | Later |
| Public feedback form is still the thin one | One message, honeypot, five per hour. The 2026-10-11 bar asked for more. | Later |
| A full human smoke of the pilot book is not recorded as done | The book exists. Signup is curated, `/limits` states English-only notes, and Start says why it is blocked. Those three are in the code. | R4 |

## Appendix B — Lane 2, security

Lane 2 read the code at `f7d22110` and ran nothing. Line numbers marked `~` are the lane's approximates. It did not read `docs/archive/`. It did not fully review the admin settings pages, the erasure internals, or the `/s/*` render components. The orchestrator check in the header supersedes the lane's "check production env now" on H1 and on L1.

| Id | Sev | Evidence | What goes wrong | Fix | Where |
|---|---|---|---|---|---|
| B1 | BLOCKER | `src/app/admin/students/[id]/whiteboard/actions.ts` ~1067–1194 (no host check on `eventsBlobUrl` / `snapshotBlobUrl`); same file ~890–935 (`lateEventsUrl` / `finalEventsBlobUrl` checked only against `/^https?:\/\//`); `src/app/api/whiteboard/[sessionId]/snapshot/route.ts` ~65–70 and `src/app/api/whiteboard/[sessionId]/events/route.ts` ~102 send `Authorization: Bearer`; same pattern in `src/lib/share/proxy-share-resource.ts` ~245, `src/lib/audio/proxy-stream.ts` ~59, `src/lib/blob.ts` ~78–106, `students/[id]/actions.ts` ~511 and ~1643. Weak checks: `src/lib/blob-harness.ts` ~13 unanchored `ALLOWED_BLOB_HOST_RE`; `students/[id]/actions.ts` ~418 uses `.includes("blob.vercel-storage.com")`. | Any approved tutor ends a session with `snapshotBlobUrl` on an attacker host. Opening snapshot or replay sends the store-wide read/write/delete token to that host. SSRF, plus deletion of every tenant's blobs. | One `assertOwnedBlobUrl`: `new URL`, https, hostname ends with `.blob.vercel-storage.com`, path under the session prefix. Call it on write. Attach the bearer token only after it passes. | S1 |
| H1 | HIGH | `src/app/api/queues/chunk-transcribe/route.ts` ~55–66 is `if (secret)`. Cron routes and the erasure worker fail closed. | If the secret is unset, an anonymous POST of an arbitrary `chunkBlobUrl` is accepted. That feeds B1, spends Whisper, and writes transcripts. | 401 when the secret is missing. Run the B1 validator on `chunkBlobUrl`. | S1. Secret is set today; still fail closed. |
| H2 | HIGH | `src/app/api/auth/gmail/connect/route.ts` ~33 and `src/app/api/auth/calendar/callback/route.ts` ~29–40 put only `{returnTo}` in `state`. Nothing is verified on return. | Login CSRF. A victim tutor who opens the attacker's callback binds the attacker's Gmail or Calendar. Parent mail and student names/times follow. | Random nonce in an HttpOnly cookie, compared to `state` on return. | S4 |
| H3 | HIGH | In-memory map in `src/lib/rate-limit.ts` and `src/middleware.ts`. `checkAndIncrementAuthThrottle` is used for account-holder login, 2FA, and OTP send. | Tutor password guessing across isolates is barely limited. | Durable throttle on the normalized email in credentials `authorize`. | S5 |
| H4 | HIGH | `src/app/signup/actions.ts` and `src/app/api/auth/account-holder/signup/route.ts` have no limit. | Mail-bomb of verify mail, "already exists" mail, and the operator notification. Burns SMTP reputation and quota. | Durable throttle per IP and per target email. | S5 |
| H5 | HIGH | `sendUpdateEmail` at `src/app/admin/students/[id]/actions.ts` ~962–1055. Arbitrary `toEmail`. No `assertTutorApproved`. Sends via `src/lib/email.ts`. | Any account, including a waitlisted one, can send mail from platform SMTP. | Approved tutor, daily cap, recipients limited to the student's contacts. | S5 |
| M1 | MEDIUM | `assertOwnsStudent` / `getStudentScope` skip approval, email verification, and 2FA. Middleware does not cover server actions. | A signed-in unapproved tutor calls actions directly. Waitlisted tutors call every action that lacks `assertTutorApproved`. | Those three checks inside `getStudentScope`. | S3 |
| M2 | MEDIUM | `resolveSignupApproval` in `src/lib/auth-db.ts` and `src/lib/tutor-approval-scope.ts`. | An allowlisted email is APPROVED before it is verified. Anyone who sets the password arrives approved. | Defer APPROVED until `emailVerifiedAt`. | S3 |
| M3 | MEDIUM | `generateNoteFromTextAction` at `src/app/admin/students/[id]/actions.ts:248`. Transcription and TURN minting are gated only by approval. | One approved stranger runs up OpenAI and TURN cost. | Per-tutor daily token and minute caps, fail closed. | S6 |
| M4 | MEDIUM | `src/app/admin/students/[id]/page.tsx` ~80–86, `admittedOrgInstructor`. Notes and account pages use `canAccessStudentRow`. | Any org instructor opens any org learner page and sees learner and session metadata. | The session-tutor check in `src/lib/org-session-access.ts`. | S2 |
| M5 | MEDIUM | `src/app/verify-email/route.ts` ~50–75. | Every replay within 24 hours mints a fresh session. A leaked link is takeover and revokes the owner's sessions. | One-time use, or login required after the first use. | S7 |
| M6 | MEDIUM | `src/app/api/auth/gmail/callback/route.ts` ~21, `new URL(returnTo)` on unvalidated `state.returnTo`. Calendar uses `safeCalendarOAuthReturnTo`. | `//evil.com` leaves the site. The lane confirmed URL parsing turns that path into an external host. The victim still has to hit the callback with that state. The lane also described the rating as low/medium for that reason. The structured list keeps it MEDIUM. | Reuse `safeCalendarOAuthReturnTo`. | S4 |
| M7 | MEDIUM | `src/lib/whiteboard/proxy-blob-asset.ts` and `src/lib/whiteboard/blob-asset-in-scope.ts` (`PATH_RE` unanchored) return the stored content type inline. CSP allows `'unsafe-inline'`. | An uploaded SVG with script runs on our origin when a signed-in user opens it. | `Content-Disposition: attachment` plus `Content-Security-Policy: sandbox`, or refuse SVG. | S7 |
| L1 | LOW | `src/lib/otp-challenge.ts` ~239 and ~267, `src/lib/two-factor-enrollment.ts` ~37, `src/app/admin/students/[id]/actions.ts` ~269. Fixed code `847291` when `PLAYWRIGHT_TEST=1`. Other test routes have a production lock. | A production env that sets the flag accepts the fixed OTP. | Gate on `isPlaywrightHarnessActive()`. | S8. Flag is unset on production today. |
| L2 | LOW | Tutor `authorize` skips bcrypt for unknown emails. | Timing reveals which emails exist. | Dummy compare, as account-holder login already does. | Later |
| L3 | LOW | `resolveVerifiedOrgOwner`; signup redirect. | Enumeration oracle. See the disagreement with lane 1 in Later. | Tie-break, then close the oracle. | Later |
| L4 | LOW | Google sign-in. | `email_verified` is not checked. | Require it. | Later |
| L5 | LOW | CSP `script-src`. | `'unsafe-inline'` and `'unsafe-eval'`. No `object-src`, `base-uri`, or `form-action`. `connect-src` allows any `*.public.blob.vercel-storage.com`. | Tighten. | Later |
| L6 | LOW | Account-holder signup. | Registering another person's email stores a password the attacker knows. The verify click activates it. | See Later. | Later |
| L7 | LOW | Relay `join-room`. | Room id only. Ciphertext for strangers (AES-GCM). They can flood the room. | Signed join token. | Later |

### Verified safe (lane 2)

| Item | What the lane checked |
|---|---|
| `/api/test/*` | Locked in production by `src/lib/playwright-test-route.ts`. The OTP constant in L1 is the exception. |
| Cron and erasure auth | `verifyCronSecret` and `verifyErasureWorkerAuth` fail closed. |
| Ownership | Student, note, recording, schedule, and whiteboard actions go through `assertOwnsStudent`, `assertOwnsMutableStudent`, and `assertOwnsWhiteboardSession`. Org role changes, invites, and member removal use `assertOrgRole`. Operator, impersonation, tutor-approval, and cost surfaces are gated. |
| Share links and audio | `/s/*` and the share APIs require an account-holder or learner session tied to the student. Unclaimed students are denied. Blobs are private. Audio proxies check access. |
| Join | `/join/[sessionId]` requires a `SessionParticipant` row. |
| Password reset | Hashed token, one-hour TTL, canonical base URL. |
| Verify and OAuth links | Host allowlist blocks host-header poisoning. |
| Account-holder login | Durably throttled. Learner PIN hard-lock is in Neon. |
| JWT role refresh | Every 5 minutes. Fails closed for deleted accounts. |
| Whiteboard keys | Encrypted at rest. Delivered only to authorized participants. |
| TURN credentials | Minted only on authorized pages. 24-hour TTL. |

## Appendix C — Lane 3, legal versus behavior

Lane 3 edited nothing and ran nothing. It could not fetch the live mortensenapps.com umbrella, so umbrella claims are UNVERIFIABLE. It did not read `docs/archive/`. Privacy and Terms line numbers are approximate (±5). Code lines are the lane's citations. The header's env check supersedes the "production `NOTES_AUTH_WALL` is unconfirmed" blocker: the wall is on in production.

| Promise | Page:line | Verdict | Evidence | Fix | Where |
|---|---|---|---|---|---|
| Whiteboard off means the board is deleted from our servers after End, with a retry pass | privacy ~83, 301–303, 340–342; terms ~210 | **TRUE** | `src/lib/whiteboard/board-purge.ts:44–72` (intent stamped at End), `:120–196` (two-pass prefix delete), `:240–300` (sweep); `vercel.json` cron `7,22,37,52 * * * *` | None | — |
| Online, audio off leaves out the student's voice; in person, audio off saves nothing | privacy ~82, 276–279 | **TRUE** | `src/lib/consent-toggle-copy.ts:152–176` (`offEffect`) | None | — |
| Notes off means no transcript and no notes | privacy ~92, 245–248 | **TRUE** | `src/lib/recording/session-capabilities.ts:333–347`, `src/lib/recording/consent-gates.ts:96` | None | — |
| A session cannot start without a consent record, online or in person | privacy ~387; terms ~201 | **TRUE** | `src/lib/scheduling/session-entry.ts:115–117` (`unclaimed`, `consent_missing_*`) | None. The create-time gap is D7. | D7 |
| Teaching accounts require two-factor sign-in | privacy ~366 | **TRUE** | `src/middleware.ts:288–290`. Test accounts, impersonation, and the env-admin are exempt. | None | — |
| Share links require sign-in | privacy ~391 | **PARTIAL** | `src/lib/share-access-scope.ts:64–68`, `:117–122`. Off when `NOTES_AUTH_WALL` is `"false"` or `"0"`. Anonymous-grace path remains. | Production wall is on. Bypass removal is Later. | Later |
| Whiteboard sync key is encrypted at rest and given only to authorized people | privacy ~232–241 | **TRUE** | `prisma/schema.prisma:533` | None | — |
| Whiteboard board data lives in a US-region Vercel Blob (also stated for Neon and Vercel) | privacy ~131–134, 261–263, 314 | **UNVERIFIABLE** | Region is a vendor setting. | Neon is `us-east-1` and Vercel functions are `iad1` (lane 4). Blob region still needs the dashboard. | Later |
| Tutors can delete students and notes in the app | privacy ~324 | **PARTIAL** | `src/app/admin/students/[id]/actions.ts:838–841` is a DB-only delete. `notes-actions.ts:477–481` says audio, events, and snapshot blobs are not deleted. | Delete the blobs in both actions. | D1 |
| "Delete this session and all recording data?" plus "stay until the tutor deletes that session" | privacy ~343; `TutorNotesSection.tsx:670` | **FALSE** | Audio, events, and snapshot blobs survive. Only `scripts/blob-cleanup.mjs` can find them. After student delete, `enumerateLearnerFamilyBlobs` cannot, so a later erasure cannot either. | D1, or reword the dialog and the policy. The ranked fix is the code. | D1 |
| Deletion request is completed within 30 days | privacy ~350; terms ~210 | **PARTIAL** | No self-serve path. Operator email plus `/admin/erasure` (`src/lib/erasure/request-erasure-by-admin.ts:20`, 7-day grace). Six-hour cron then purges. The clock is manual and unmonitored. | Intake plus an alert. | D6 |
| Erasure deletes the child's data | privacy ~400–492 | **PARTIAL** | `src/lib/erasure/process-erasure-job.ts:156–260` clears blobs, transcripts, recordings, notes, name, and parent email. It does not clear `EmailMessage` (`prisma/schema.prisma:754`: recipient, body, link). `docs/LEGAL-SYNC.md` admits Google Calendar events, logs, OpenAI, and Neon backups also remain. | Scrub `EmailMessage`. List what survives. | D2 |
| Kept consent record has no name or email | privacy ~354 | **PARTIAL** | Linked to the tombstoned `LearnerProfile` and the tutor (`ConsentRecord`, `prisma/schema.prisma:1527–1552`). Pseudonymous. | Lawyer, then reword. | A2 |
| "We do not retain children's personal information indefinitely" | privacy ~337–339, 451–453 | **FALSE** | No age-out job. The next sentence already says a person has to delete the data. | Delete the sentence, or build the job. | D3 |
| Gmail/Calendar tokens in "secure database storage" | privacy ~172, 198 | **PARTIAL** | `OAuthEmailConnection.refreshToken` is a plain `String` (`prisma/schema.prisma:1104–1109`). The lane called the wording vague, with Neon encryption at rest as the only protection. | Encrypt with `src/lib/crypto/at-rest.ts`, or say "stored in our database". | D3 |
| OpenAI: DPA, no training | privacy ~250–275, 430–433 | **UNVERIFIABLE** | No signed DPA in the repo. The cited enterprise-privacy page does not cover API retention. | Confirm the DPA. Disclose the API retention window. | A1 |
| "Student session is being recorded by your tutor" | `WhiteboardWorkspaceClient.tsx:6054, 6113, 7035` | **FALSE (conditional)** | The banner is shown when audio and the whiteboard are both off. | Conditional on capabilities. | D4 |
| Share links are tokenized and revocable | privacy ~391 | **TRUE** | `src/lib/erasure/process-erasure-job.ts:230–233` revokes on erasure | None | — |

### Collected or sent, and not disclosed (lane 3)

| Item | Evidence | Where |
|---|---|---|
| Cloudflare TURN | `src/lib/av/turn-ice-servers.ts` | D3 |
| Google STUN | `src/lib/av/peer-mesh.ts:63–64` | D3 |
| Whiteboard relay `wb.mortensenapps.com` | Not on the subprocessor list | D3 |
| SMTP provider | `src/lib/env.ts:16–21` | D3 |
| `ProductEvent` and `CostEvent` | `prisma/schema.prisma:1187–1245` | D3 |
| Child logins (username, PIN, family id, device sessions) | `LearnerCredential`. The page says minors do not have tutor accounts. | D3 |
| Google sign-in scopes | `openid email profile`, `src/auth-options.ts:49` | D3 |
| Browser IndexedDB audio drafts and upload outbox | The page mentions board recovery copy only. | D3 |
| Rate-limit and IP data | Not listed | Later |
| No Terms or Privacy assent at signup | `src/app/signup/page.tsx`, `src/app/account/signup/page.tsx`. Footer links only. | D5 |
| Umbrella preamble "where silent, the umbrella governs" | Links use the registered `www.` form (privacy ~57, ~525; terms ~52, ~289). Can import claims the product pages corrected. Not verifiable here. | A2 |

### Lane 3 blockers, and the lawyer list

The lane's eight blockers map as follows: blob delete on tutor/student delete (D1), the false indefinite-retention sentence (D3), `EmailMessage` left after erasure (D2), the unmonitored 30-day clock (D6), no assent at signup (D5), undisclosed processors and child credentials (D3), the unconditional recording banner (D4), and the then-unconfirmed production share wall plus the unsigned OpenAI DPA (wall resolved in the header; DPA is A1).

Lawyer questions from this lane are A2, plus COPPA exposure in the 2FA/SMS opt-in and undisclosed analytics events about minors.

## Appendix D — Lane 4, hosted services

Lane 4 compared the docs and `src/lib/env.ts` to read-only Vercel, Fly, and Neon queries. No deploys. No decrypted env values. Its own summary: production code on usemynk.com matches the latest master application code, the relay is one machine again, and the gaps that matter before strangers arrive are alerting, a six-hour database restore window, and a reaper that will not end abandoned sessions.

| Service | Expected | Actual | Status | Risk | Fix | Where |
|---|---|---|---|---|---|---|
| Vercel production deploy | Latest master | Promoted `5d84a96a` (2026-12-16, A/V glare merge) on `usemynk.com`, `www` (308 to apex), `tutoring-notes.vercel.app`. Later master commits through `06753139`, including `f7d22110`, are docs-only. Those production builds are CANCELED. Non-docs diff after `5d84a96a` is empty. | **OK** | None for app code. A docs commit will not ship a relay or env fix. | Do not treat a canceled docs build as a failed release. | Header |
| Vercel plan / duration | Pro, so `maxDuration = 300` is real | Team plan pro, active. Functions in `iad1`, fluid on. | **OK** | Hobby would cap long transcribe and cleanup at 60 seconds. | Keep Pro. | Later |
| Vercel crons | `vercel.json`: transcribe `*/15`, erasure `0 */6`, session-cleanup `7,22,37,52` | Same three schedules, enabled, on the promoted deployment. `CRON_SECRET` is set on production and preview. `ERASURE_WORKER_SECRET` is not set. Cron auth accepts `CRON_SECRET`. | **OK** config / **UNKNOWN** health | A 401 or 500 is invisible. Orphan transcripts, board purge, and the reaper stop with no page. | Confirm recent 200s, then alert on non-200. | O1 |
| Vercel production env | `src/lib/env.ts` plus cron, blob, sync, 2FA, SMTP, Google, TURN, Twilio | Present: `DATABASE_URL`, `DIRECT_URL`, `NEXTAUTH_SECRET`, `NEXTAUTH_URL`, `WHITEBOARD_SYNC_URL`, blob, OpenAI key, TOTP and HMAC secrets, SMTP (`HOST` / `PORT` / `SECURE` / `USER` / `PASS` / `FROM`), Google client id and secret, both Cloudflare TURN names, all three Twilio names, `CRON_SECRET`, `SETUP_SECRET`. `NOTES_AUTH_WALL` unset means the share wall stays on. | **OK** | `NEXTAUTH_URL` and `WHITEBOARD_SYNC_URL` values were not readable. A wrong sync URL would not show up here. | Read those two hosts in the dashboard. Do not print them. | Later |
| Vercel preview env | Docs §5.5: preview `NEXTAUTH_URL` is `https://tutoring-notes.vercel.app` | No preview `NEXTAUTH_URL`. Preview email links use `VERCEL_URL`. `preview.usemynk.com` is verified and pinned to `feat/org-qol`, which is not an ancestor of master. | **WRONG** | Preview Google sign-in and "the preview site" are neither production nor current master. | Set preview `NEXTAUTH_URL` on purpose. Repoint the alias when that branch is not under test. | A5, Later |
| Fly `wb-mortensen` | Exactly 1 machine until a shared socket.io adapter exists; auto-start; TLS for `wb.mortensenapps.com`; pin `03ff4358…` | 1 machine, `iad`, shared-cpu 256MB, stopped (auto-stop, auto-start on, `min_machines_running = 0`, scale count 1). Cert Issued. Only Fly app. Image is release v3 (24 Apr 2026). Dockerfile pin has never changed and is the only relay commit, same day as that release. The SHA is not labeled on the image. | **OK** | The next `fly deploy` can create a second machine and split rooms, with no alarm. Stopped plus a checks warning is scale-to-zero. | After every deploy, `fly machines list` and scale back to 1 if needed. Uptime check on `wss://wb.mortensenapps.com`. | O3, O1 |
| Neon `fancy-tooth-85177003` | Launch; prod branch; suspend 300s; 0.25–8 CU | Branch `production` (`br-shiny-queen-ama6k5x9`), default, not protected, about 120MB, idle, suspended, suspend 300s, 0.25–8 CU, `us-east-1`. `history_retention_seconds` = 21600 (6 hours). Snapshot list empty. `pooler_enabled` is false. Whether `DATABASE_URL` uses the pooler host was not read. | **WRONG** on backups | A bad write is unrecoverable after 6 hours. An unprotected branch can be reset. Unpooled serverless connections can exhaust under load. | Protect production. Raise the restore window or add snapshots. Point `DATABASE_URL` at the pooler host if it is not already. | O2, A4, Later |
| Neon branches / spend | Prod plus one dev branch; scale-to-zero | Live: production and `preview-dev` (last reset 26 Aug, still used). `pen-testing` archived. Compute-unit-seconds: Jul about 623k, Aug about 1.16M, Sep about 93k, Oct about 29k, Nov about 9k. December active time so far about 5.6h. | **OK** | Spend stays low only while crons stay at 15 minutes and computes suspend. | None now. | Later |
| TURN | §4.6 and `docs/LIVE-AV.md`: Cloudflare mint, else STUN. §5.2 still says "no TURN". | Both `CLOUDFLARE_TURN_*` names exist on production and preview. Code returns null and logs `turn_credentials result=unconfigured` if either is empty or Cloudflare errors. The room still opens. | **OK** config; **docs conflict** | Symmetric NAT fails open to STUN and looks like "Connecting…". §5.2 sends someone to build a path that exists. | Rewrite §5.2 to match §4.6. Confirm a live `result=ok`. Do not print the token. | O5 |
| Email / SMS | SMTP optional, skip if unset. Twilio fail-closed. | All SMTP names and all three Twilio names are on production. `sendSms` returns `{ sent: false }` when any Twilio name is missing. `isEmailConfigured` is host+user+pass. | **OK** | Delivery can still be broken, with no alert. `GMAIL_CONNECT_ALLOWLIST` is unset, so every admin may start Gmail-send OAuth. | One test mail and one test SMS. Set the Gmail allowlist. | O6 |
| Google OAuth | Three redirect paths, production host `usemynk.com` | Code asks for `/api/auth/callback/google` (NextAuth; `openid email profile`), `/api/auth/gmail/callback` (`gmail.send`), and `/api/auth/calendar/callback` (`calendar.events.owned`). Gmail and Calendar use the allowlisted request host. Console list was not visible. | **UNKNOWN** | A missing console URI breaks sign-in or calendar connect only. | Allow those three paths on `https://usemynk.com` and `https://preview.usemynk.com`. | A3 |
| Monitoring | Some alarm if errors, the relay, crons, or OpenAI spend spike | No log drains. No Sentry or Datadog in app code. OpenAI spend is `CostEvent` rows only. Fly's HTTP check does not page anyone, and it does not run while the machine is stopped. | **MISSING** | Hermetic tests stay green while production is broken. | Vercel error alert, cron non-200, HTTPS/WSS check on the relay, daily OpenAI / `CostEvent` ceiling. | O1 |

Lane 4's own top-five risks, plus the preview host, are O1 (nothing pages you), O3 (a deploy can split the relay), O2 (six-hour restore, branch unprotected), O4 (`CONSENT_REAPER_MODE` unset, so dry-run), O5 (TURN configured and failing open to STUN, while §5.2 says TURN does not exist), and A5 (`preview.usemynk.com` serves `feat/org-qol`).
