# Recorder lifecycle — architecture + cheat sheet

> Audience: an agent (or a future you) picking up whiteboard / recording
> work in this repo for the first time. Read this BEFORE editing
> `lifecycle-machine.ts`, `upload-outbox.ts`, `endWhiteboardSession`,
> `WhiteboardWorkspaceClient.handleEndSession`, or anything that
> claims to "improve" how segments are uploaded.

This doc is the contract surface for the workspace's three-pillar
recording stack (Phase 1 of the
[pilot-ready master plan](../../tutoring-notes/AGENTS.md#north-star)):

1. **Pillar 1 — Lifecycle FSM** — pure function, single source of
   truth for "are we capturing right now?".
2. **Pillar 2 — IndexedDB upload outbox** — durable queue for audio
   segments; survives refreshes; serial-within-stream, parallel-
   across-streams.
3. **Pillar 3 — Atomic `endWhiteboardSession`** — one server
   transaction stamps `endedAt`, swaps the canonical `eventsBlobUrl`,
   registers every uploaded segment, persists the optional
   `snapshotBlobUrl`, and revokes live join tokens.

Plus the Phase 1c surfaces that the three pillars enable:

4. **Snapshot PNG generation** — best-effort thumbnail rendered on
   End and persisted via the optional `snapshotBlobUrl` column.
5. **Workspace preview-before-Start** — the same Phase 1a scene-paint
   engine that powers replay, embedded into the workspace route for
   ended sessions.

**Companion doc — [LIVE-AV.md](LIVE-AV.md).** The live-A/V stack
(peer mesh, signaling, Web Audio fan-out, per-peer recording-mute,
audio-flow gate) is the workspace's other half of the recording
contract. Phase 4d's `participantsWithFlowingAudio` /
`everHadAudioFlow` FSM inputs are owned by LIVE-AV but consumed
by Pillar 1 here. Read LIVE-AV.md BEFORE editing `useLiveAV.ts`,
`peer-mesh.ts`, or `mic-recorder-audio.ts` `addRemoteAudio`.

> **Reliability rule of thumb:** If you can't draw the data-flow on
> a napkin from memory, don't change it. The pillars exist *because*
> Sarah lost real sessions to an earlier flat poll-loop end-flow.

---

## Map of source files

| Concern | File | Notes |
|---|---|---|
| FSM (Pillar 1) | `src/lib/recording/lifecycle-machine.ts` | Pure `evaluateLifecycle(inputs) → outputs`. Multi-stream + multi-participant from day one. |
| FSM tests | `src/__tests__/recording/lifecycle-machine.test.ts` | Plain Jest, no DOM. |
| Outbox (Pillar 2) | `src/lib/recording/upload-outbox.ts` | IndexedDB-backed; per-`(sessionId, streamId, segmentId)` dedupe; serial-within-stream, parallel-across-streams. |
| Outbox singleton + helpers | `src/lib/recording/upload-outbox-instance.ts` | `getOutbox()`, `drainOutboxOrTimeout`, `assembleEndSessionSegments`, `finalizeOutboxAfterEnd`. |
| Atomic end action (Pillar 3) | `src/app/admin/students/[id]/whiteboard/actions.ts` → `endWhiteboardSession` | One Prisma transaction. Never call its sub-mutations directly. |
| Workspace integration | `src/app/admin/students/[id]/whiteboard/[whiteboardSessionId]/workspace/WhiteboardWorkspaceClient.tsx` → `handleEndSession` | Stage-by-stage; see "End-session flow" below. |
| Snapshot PNG (Phase 1c) | `src/lib/whiteboard/snapshot-png.ts` | `generateSessionSnapshotPng(api)` — best-effort, never blocks End. |
| Snapshot upload | `src/lib/whiteboard/upload.ts` → `uploadWhiteboardSnapshot` | Reuses `/api/upload/blob` with `kind: "whiteboard-snapshot"`. |
| Workspace preview-before-Start (Phase 1c) | `src/app/admin/students/[id]/whiteboard/[whiteboardSessionId]/workspace/WorkspacePreviousSessionPreview.tsx` | Read-only Excalidraw + scene-paint engine. Second consumer of the engine after `WhiteboardReplay`. |
| Scene-paint engine | `src/lib/whiteboard/scene-paint.ts` | `buildSceneAt`, `createScenePainter`, `createCameraFitter`. Pure module — no Excalidraw runtime import. |

---

## Pillar 1 — Lifecycle FSM

`evaluateLifecycle(inputs) → outputs` is a **pure function**. Re-render
of the workspace re-evaluates with current props; same inputs always
produce the same outputs. The host owns all latches that need to
survive across renders (the canonical example is `everHadParticipants`
— once true, stays true).

### Inputs you must thread (read the docblock for each)

```text
LifecycleInputs {
  tutorWantsRecording: boolean
  participants:        ReadonlySet<peerId>
  everHadParticipants: boolean       // host-owned latch
  soloEnabled:         boolean       // env flag
  syncEnabled:         boolean       // WHITEBOARD_SYNC_URL set?
  inputStreams:        ReadonlyMap<streamId, "ok"|"degraded"|"failed">
  networkOk:           boolean
  audioClockMs:        number
  inFlightStreamCount?: number       // from outbox observer
  endIntent?:          "stopping"|"uploading"|"done"|"failed"
  // Phase 4d Commit 6 — see LIVE-AV.md invariant #10
  participantsWithFlowingAudio?: ReadonlySet<peerId>
  everHadAudioFlow?:   boolean       // host-owned sticky latch
}
```

### Outputs you must consume

```text
LifecycleOutputs {
  state:               "idle"|"armed"|"recording"|"paused"|"stopping"|
                       "uploading"|"done"|"failed"
  armedReason?:        "awaiting_first_participant" | "awaiting_audio_flow" | ...
  pausedReason?:       "all_participants_disconnected" | ...
  shouldCaptureWB:     boolean
  shouldCapture:       (streamId) => boolean   // gate MediaRecorder.start
  wbClockMs:           number
  uiPillKind:          "off"|"armed"|"recording"|"paused"|"saving"|"error"
  inFlightStreamCount: number
  recordingActive:     boolean      // legacy boolean for old call sites
}
```

### Multi-stream + multi-participant: rules to remember

* `inputStreams` is the **only** place capture-stream IDs live in the
  FSM. Today only `tutor:mic` is added by the workspace. Phase 4 adds
  `student:peer-<peerId>:mic` rows by mutating the host map; the FSM
  contract does not change.
* `participants` is "non-tutor peer IDs". `participants.size === 0`
  with `soloEnabled === true` and `!everHadParticipants` ⇒ **armed
  with solo grace**, not paused. Group sessions are
  `participants.size >= 2` and continue recording as long as **at
  least one** student is present (`paused` only when *all* drop).
* Failed streams (`health === "failed"`) are excluded from
  `shouldCapture(...)` but do **not** alone push the FSM into
  `paused` — that's reserved for participant / network conditions.

### Don't do this

* ❌ Don't read `participants.size === 2` anywhere. The FSM is
  correct for N participants; hard-coding 2 will silently break
  group sessions.
* ❌ Don't add a side effect inside `evaluateLifecycle`. Pure
  function. If you need to fire something on a state change, do it
  in the host's `useEffect` keyed off the FSM's output.
* ❌ Don't bypass `shouldCapture(streamId)` and start a
  `MediaRecorder` on your own. The FSM is the gate.

---

## Pillar 2 — IndexedDB upload outbox

The outbox is a **per-browser singleton** (`getOutbox()` from
`upload-outbox-instance.ts`). It owns:

* Persistence of audio Blob refs across refresh
  (IDB store: `tutoring-notes-upload-outbox`, keyed by row `id`).
* Retry / backoff (1s, 2s, 5s, 15s, 60s; permanent-fail at 50 attempts).
* Per-`(sessionId, streamId, segmentId)` dedupe via a `unique: true`
  IDB index — racing enqueues can't double-insert.
* Worker scheduling: **serial within a stream** (so segment N+1 can't
  pass segment N) and **parallel across streams** (so a future
  `student:peer-7:mic` upload doesn't queue behind `tutor:mic`).
* `obx=<short>` log lines per row transition for prod debugging.

### Lifecycle of one segment

```text
MediaRecorder.stop() in useAudioRecorder
        ↓
useAudioRecorder.onWorkspaceAudioRecorded({ blob, mimeType, ... })
        ↓
WhiteboardWorkspaceClient.handleAudioRecorded
        ↓
outbox.enqueue({ sessionId, streamId: "tutor:mic", segmentId, blob, ... })
        ↓ IDB write
        ↓ worker picks up
        ↓ POST /api/upload/blob kind:audio (Vercel Blob client-direct)
        ↓ row.blobRemoteUrl set; row marked uploaded
        ... (waits for End to register against SessionRecording)
        ↓
endWhiteboardSession({ segments: [...all uploaded rows] })
        ↓ SessionRecording.createMany inside the atomic txn
        ↓ finalizeOutboxAfterEnd(sessionId) drops the IDB rows
```

### Observers

```ts
const sub = outbox.observe(sessionId).subscribe((state) => {
  // state: { state, inFlightStreamCount, byStream, lastError }
});
sub.unsubscribe();
```

Used by:
* `WhiteboardWorkspaceAudioBridge` (drives the recording-pill copy).
* `WhiteboardWorkspaceClient.handleEndSession` (drives the End
  button's "Saving last N segment(s)…" copy).

### Don't do this

* ❌ Don't bypass the outbox to "just upload directly". The outbox
  is what makes recovery from a refresh possible. A direct upload
  that crashes between MediaRecorder.stop() and the network call
  silently drops audio.
* ❌ Don't add a per-stream worker outside the outbox. The
  serial-within / parallel-across guarantee depends on a single
  worker scheduling all rows.
* ❌ Don't schema-version the IDB rows ad-hoc. The outbox migration
  story is "additive only" — deletes / renames must be paired with
  a guarded read path.

---

## Pillar 3 — Atomic `endWhiteboardSession`

```ts
endWhiteboardSession(
  whiteboardSessionId,
  finalEventsBlobUrl,
  opts?: {
    snapshotBlobUrl?: string;
    segments?: EndSessionSegment[];
  }
): Promise<{ endedAt, durationSeconds, registeredSegments }>
```

One Prisma transaction. In order:

1. **Update `WhiteboardSession`**: `endedAt`, `eventsBlobUrl`,
   `snapshotBlobUrl?` (Phase 1c), `durationSeconds`.
2. **Validate + dedupe** the `segments` payload via
   `validateEndSessionSegments` (rejects out-of-namespace blob
   URLs, empty `streamId`/`mimeType`, negative `sizeBytes`,
   non-finite `audioStartedAtMs`). Throws BEFORE any DB write.
3. **Sort un-deduped segments** by `(audioStartedAtMs ASC, streamId
   ASC)`; continue `orderIndex` from the existing max for this
   session.
4. **`SessionRecording.createMany`** with `skipDuplicates: true`
   (each row stamped with `streamId`).
5. **Revoke join tokens**: `whiteboardJoinToken.updateMany` flips
   active tokens off so no late-joining student can land in a closed
   room.

`snapshotBlobUrl` is **optional** — passing `undefined` is a no-op
on that column, which is exactly what the snapshot pipeline relies
on when generation fails best-effort.

### Don't do this

* ❌ Don't call `db.sessionRecording.create` from anywhere in the
  workspace. Use `endWhiteboardSession` (or, for the legacy single-
  segment path, `registerWhiteboardSessionAudioSegmentAction`) so
  the dedupe + ownership checks run.
* ❌ Don't `await` snapshot upload before `endWhiteboardSession`.
  The snapshot is best-effort; events + audio finalization is the
  durability boundary. See `WhiteboardWorkspaceClient.handleEndSession`
  step 5b for the structural pattern.

---

## End-session flow (the diagram you'll wish you'd had)

```text
[End button click]
        │
        ▼
1. setUserWantsRecording(false)            # FSM stops capture
        │
        ▼
2. drainOutboxOrTimeout(wbsid, 15s)        # all in-flight uploads land
        │      timeout? → error banner, abort, leave outbox intact
        ▼
3. segments = assembleEndSessionSegments(wbsid)   # deterministic order
        │
        ▼
4. uploadWhiteboardEvents({ wbsid, eventsJson })  # canonical events.json
        │
        ▼
5. snapshot = generateSessionSnapshotPng(api)     # PHASE 1c
        │      try/catch, returns null on any failure
        ▼
5b. snapshotBlobUrl = uploadWhiteboardSnapshot({ ... })  # PHASE 1c
        │      try/catch — never blocks step 6
        ▼
6. endWhiteboardSession(wbsid, eventsBlobUrl, { segments, snapshotBlobUrl? })
        │      atomic txn — see Pillar 3
        ▼
7. finalizeOutboxAfterEnd(wbsid)           # drop IDB rows
        │
        ▼
8. onSessionEnded?.() → shell flips mode="review"  # A3 in-shell flip
   ↳ fallback: router.replace(reviewHref) + router.refresh()  # if no shell
```

**Order is load-bearing.** Steps 1-4 must happen exactly in that
order; step 5/5b can fail without affecting steps 6-8; step 7 must
happen after step 6 succeeds (otherwise a refresh between 6 and 7
would leak orphan rows and re-upload them on next mount).

**A3 clarification on step 8 (Phase A, 2026-06-11):** step 8 is now an
**in-shell mode flip** rather than a page navigation. `WhiteboardSessionShell`
receives an `onSessionEnded` callback from the workspace; when `handleEndSession`
reaches step 8 it calls `onSessionEnded?.()` which sets `mode="review"`.
This unmounts the live subtree (firing sync disconnect + useLiveAV
teardown + active-ping cleanup), then mounts `SessionReviewMode` (notes
primary, read-only board preview, lazy replay drill-down). The URL does not
change. The standalone review route (`/admin/students/[id]/whiteboard/[whiteboardSessionId]`)
still works for revisiting past sessions and deep links from notes.

**Legacy fallback:** if `onSessionEnded` is undefined (e.g. a caller that
doesn't use `WhiteboardSessionShell`), step 8 falls back to the original
`router.replace(reviewHref) + router.refresh()` navigation.

**Phase 1c clarification:** most high-value immediate-post-session actions
(AI-generate notes, replay, snapshot, share-link copy) are now in the
in-shell `SessionReviewMode`. The preview-before-Start surface
(`WorkspacePreviousSessionPreview`, Pillar 4 Task 6) still serves the
**re-entry** case: a tutor returning to `/workspace` later (pinned tab,
browser bookmark, manual URL) sees the final-frame preview + Start-new
affordance. See the "Workspace preview-before-Start" section below.

---

## Phase 1c surfaces

### Snapshot PNG (`src/lib/whiteboard/snapshot-png.ts`)

* `generateSessionSnapshotPng(api, { whiteboardSessionId, ... })`
  returns `{ blob, sizeBytes, mimeType: "image/png" } | null`.
* **Best-effort by contract.** Every failure mode (null api, empty
  scene, dynamic import fails, `exportToCanvas` throws,
  `canvas.toBlob` returns null or hangs past 8s) returns `null` and
  logs `[snapshot-png] snp=<short> wbsid=<id> skip: <reason>`.
* Caller (workspace `handleEndSession`) wraps the call AND the
  upload in try/catch so a snapshot bug can never block the atomic
  end-session.

### Workspace preview-before-Start (`WorkspacePreviousSessionPreview.tsx`)

* Triggered by `workspace/page.tsx` when the loaded session has
  `endedAt` set — instead of redirecting to the review surface, the
  page renders this component inside the workspace shell.
* Fetches the canonical `events.json` via the existing admin proxy
  (`/api/whiteboard/[sessionId]/events`).
* Parses with `parseEventLogBySchema` (same validator the replay
  uses), then paints the **final frame** with
  `createScenePainter(...).applyAt(maxEventTimestampMs(log))` and
  centres the camera with `createCameraFitter(...).fit()`.
* Excalidraw is mounted with `viewModeEnabled: true`, no
  `loadScene` / `changeViewBackgroundColor` actions exposed.
* Always renders the existing `<StartWhiteboardSession>` consent-
  modal trigger, even on loading / empty / error states. A snapshot
  fallback `<a>` is shown whenever `snapshotBlobUrl` is present.
* Per-session ID logging: `pvw=<short>` + `wbsid=<id>` on every
  load / paint / error transition.

---

## Video capture — design seam (post-Sarah, NOT built)

> **Ratified (Block C, C5 — Andrew 2026-06-30):** video is **designed-for**,
> not built for Sarah. This section is the architecture seam only — no
> `MediaRecorder`, no upload path, no replay UI, no consent gate, no
> migration. If you find yourself adding executable logic or a Prisma field,
> STOP — that's out of scope until a post-Sarah build wave.

### Principle — video is another per-stream lane

The recording stack already generalizes beyond a single tutor mic:

* **`SessionRecording.streamId`** is a free-form string (not an enum) —
  today's `tutor:mic` and `student:peer-<id>:mic` rows are just values.
* **Pillar 2 (outbox)** is keyed by `(sessionId, streamId, segmentId)` —
  serial-within-stream, parallel-across-streams.
* **Pillar 1 (FSM)** gates capture via `inputStreams: ReadonlyMap<streamId, …>`
  and `shouldCapture(streamId)`.
* **Tap-before-mix** ([LIVE-AV.md](LIVE-AV.md) invariant **#6a**) already
  separates per-speaker capture lanes from the single replay mixdown.
  Video is the same pattern: another lane off a raw `MediaStream`, not a
  second replay source unless explicitly chosen.

### Stream-id convention (no migration)

Future video lanes mirror the mic helpers in
`src/lib/recording/remote-stream-recorder.ts` / `lifecycle-machine.ts`:

| Lane | `streamId` | Helper (future) |
|---|---|---|
| Tutor camera | `tutor:video` | `TUTOR_VIDEO_STREAM_ID` (or equivalent) |
| Student camera | `student:peer-<peerId>:video` | `studentVideoStreamId(peerId)` |

These slot into the **same** `SessionRecording.streamId` column and the
same outbox `streamId` field — no schema change required. Grep for
`studentMicStreamId` when wiring the video helper so naming stays
consistent. Every lane builder, the `TUTOR_MIC_STREAM_ID` constant and the
one parser (`parseLane` / `isLearnerLane`, unknown ids fail closed as
learner lanes) live in `src/lib/recording/session-capabilities.ts` (consent
wave C2a); a new lane kind gets its builder and a `parseLane` case there, and
`src/__tests__/consent-guards.test.ts` fails on a lane literal anywhere else.

### What already supports video (zero schema work)

* **`SessionRecording.streamId`** — free-form; indexed
  `[whiteboardSessionId, streamId]` for end-session registration.
* **Outbox row `streamId`** — any lane can enqueue segments; worker
  scheduling is already per-stream.
* **Outbox `transcriptionOnly` flag** — per-speaker mic lanes use
  `transcriptionOnly: true` so they never become replay rows (see
  `assembleEndSessionSegments`). **Video lanes would NOT set this flag**
  — they are replay/archival candidates, not Whisper inputs.
* **FSM `inputStreams` registry** — host adds `tutor:video` /
  `student:peer-*:video` with health when capture engages; FSM contract
  unchanged.
* **`TranscriptChunk.streamId` / `speakerId`** — present for per-speaker
  audio; video does not use the transcription path unless a future product
  choice adds e.g. frame-captioning (out of Sarah scope).

### Deferred — must be built explicitly later

* **Video `MediaRecorder` lane(s)** — tap `localVideoStream` /
  `participants[i].videoStream` from `useLiveAV` (pre-mix, analogous to
  #6a's raw audio tap), segment via the same outbox contract.
* **Replay surface** — today replay is **audio + whiteboard strokes only**
  (`WhiteboardReplay`, scene-paint engine). Playing video requires a new
  replay UI (sync to `recordingTimeOffsetMs` / session clock).
* **Storage, bandwidth, cost** — video blobs are orders of magnitude
  larger than audio; Vercel Blob limits, egress, and OpenAI-adjacent cost
  models need a product decision before capture ships.
* **Consent copy + gate** — video of minors is **more sensitive than audio**.
  Must **not** reuse the audio consent gate or `allowAudioRecording`
  toggle. Gate B2 in [BACKLOG.md](BACKLOG.md) already defers
  `allowVideoRecording` until the feature exists — consent surface tracks
  feature surface. Requires **legal consult** ([CONSENT-LEGAL-CONSULT](BACKLOG.md)).
* **Retention / erasure** — video blobs must participate in erasure
  inventory and orphan reconciliation (same class of gap as
  **ERASURE-ORPHAN-AUDIO-BLOBS** in [BACKLOG.md](BACKLOG.md)).

### Single-replay-source invariant still holds

[LIVE-AV.md](LIVE-AV.md) invariant **#6**: one audio mixdown → one replay
file. Invariant **#6a**: per-speaker mic lanes are transcription-only and
structurally excluded from `SessionRecording` rows (fixes the
[`89e0fe1`](https://github.com/Arangarx/tutoring-notes/commit/89e0fe1)
non-deterministic multi-row replay bug).

If/when video ships, **decide explicitly**:

* **Replay source** — e.g. one composited or primary camera track becomes
  the session replay video (like `tutor:mic` for audio), OR
* **Archival-only** — video rows exist for compliance/download but replay
  stays audio + WB.

Do **not** let multiple uncoordinated `SessionRecording` video rows
become replay candidates without sync metadata — that recreates the
`createdAt`-race failure mode #6 documents.

### Consent + legal flag

* Video capture of minors requires a **distinct affirmative gate** — not
  implied by live-session consent, whiteboard consent, or audio recording
  consent.
* **`allowVideoRecording`** parent toggle stays unbuilt until video ships
  (Gate B2 scope rule).
* Before any pilot capture: run **CONSENT-LEGAL-CONSULT** (counsel on
  minor video retention, parent notice, and whether live A/V preview
  differs from persisted video).

---

## Cheat sheet — common questions

**Q: I want to add a new audio source (e.g. `student:peer-7:mic`).
Where do I touch?**
A: Two places. (1) FSM: ensure the host adds the new stream id to
`inputStreams` with the right health when capture engages. The FSM
will start gating it. (2) Outbox: enqueue rows with the new
`streamId`. The worker will run that stream's segments in parallel
to the tutor's. The atomic action already handles the multi-stream
payload — don't change `endWhiteboardSession`.

**Q: I want to "speed things up" by uploading the snapshot in
parallel with the events.json.**
A: Don't. The snapshot is intentionally LAST so it never delays
durability. If the snapshot is on the critical path, a snapshot bug
becomes a session loss.

**Q: I want to skip the outbox for a specific case.**
A: Don't. Even a single bypass eliminates the refresh-recovery
guarantee for that path. If the outbox contract doesn't fit, change
the contract (with tests) — don't sneak around it.

**Q: My new feature needs the FSM to react to a new condition.**
A: Add a typed input field (with a docblock that says when the host
sets it), update the decision tree in `evaluateLifecycle` with
explicit precedence, add tests in
`src/__tests__/recording/lifecycle-machine.test.ts`. Then thread the
input from the host. Do NOT introduce side effects in the FSM.

**Q: Where do I see the rid / wbsid / obx / dft / pvw / snp / avx / pvs / ers / sal / txc / bua prefixes
documented?**
A: AGENTS.md "Per-session ID logging is mandatory." section. `slc` session and student delete also write `blob_deleted`, `blob_delete_failed`, `blob_delete_skipped`, `blob_delete_rejected`, `events_permanent`, `session_delete_blobs_failed` / `student_delete_blobs_failed` with `failed=<n>` or `reason=host_mismatch`, and `spare_close_failed` (studentId and inviteId, never a token). `bua` is the blob URL guard (`src/lib/blob-url-guard.ts`): rejected hosts and prefixes, a withheld token, and SVG attachment. Never log the raw URL or the blob token. The
3-letter prefixes used in this stack are `wbsid` (whiteboard
session id), `obx` (outbox row), `dft` (in-progress audio draft
IndexedDB row — W1 crash/refresh durability), `snp` (snapshot generation),
`pvw` (preview-before-start), `pvs` (per-page whiteboard pan/zoom —
Phase 5 task 8), `rid` (audio recorder), `avx`
(live-A/V session — Phase 4a `peer-mesh.ts` + `signaling.ts`; per-peer
events also carry a `peer=<remotePeerId>` subkey), `imp`
(impersonation lifecycle — SEC-1; key lines:
`[imp] imp=<logId> admin=<adminId> impersonating=<targetId> start`,
`[imp] imp=<logId> exit admin=<adminId>`), `tfa`
(TOTP 2FA lifecycle — Identity Phase 1; key lines:
`[tfa] tfa=<id> adminUserId=<id> action=enroll-start`,
`[tfa] tfa=<id> adminUserId=<id> action=enroll-confirm`,
`[tfa] tfa=<id> adminUserId=<id> action=verify-success`,
`[tfa] tfa=<id> adminUserId=<id> action=verify-fail`,
`[tfa] tfa=<id> adminUserId=<id> action=backup-code-used codeId=<id>`,
`[tfa] adminUserId=<id> action=reset reset-by=<adminId>`), `lpr`
(LearnerProfile ownership-assertion denials + learner login events — `assertOwnsLearnerProfile`,
`action=login`, `action=login_failed`, `action=hard_lock_triggered`,
`action=hard_lock_cleared_by_parent`; hard lock and unlock also written by the Neon-backed
`LearnerLoginThrottle` layer via call sites in `src/app/api/auth/learner/login/route.ts` and
`src/app/account/children/[id]/actions.ts`; key lines:
`[lpr] lpr=<learnerProfileId> action=login device=<sessionId>`,
`[lpr] lpr=unknown action=hard_lock_triggered handle=<familyId>:<username>`,
`[lpr] lpr=<learnerProfileId> action=hard_lock_cleared_by_parent credKey=<familyId>:<username>`),
`ers` (erasure lifecycle — `src/lib/erasure/`; every transition writes
`[ers] ers=<jobId> action=<action> ...` or `[ers] action=<action> ...` when no job yet;
key lines:
`[ers] ers=<jobId> action=requested scope=<kind> scopeId=<id> principal=admin:<adminUserId>`,
`[ers] action=tombstone_learner_profile scopeId=<lpId> sessions_revoked=<n>`,
`[ers] action=tombstone_account_holder scopeId=<ahId> ...`,
`[ers] action=soft_disable_credential scope=<kind> scopeId=<id> count=<n>`,
`[ers] action=grace_gated ers=<jobId> eligibleInMs=<n>`,
`[ers] action=phase_advance from=<status> to=<status> ers=<jobId>`,
`[ers] action=cancel_restore_completed ers=<jobId>`,
`[ers] action=cancel_restore_failed ers=<jobId> error=<msg>`,
`[ers] action=untombstone_learner_profile scopeId=<lpId> ers=<jobId>`,
`[ers] action=credential_reenabled count=<n> ers=<jobId>`,
`[ers] action=content_access_denied studentId=<id> ers=<jobId>`,
`[ers] action=session_create_denied studentId=<id> rid=<rid> ers=<jobId>`,
`[ers] action=session_start_denied wbsid=<id> studentId=<id> ers=<jobId>`,
`[ers] action=completed ers=<jobId>`),
`sal` (share-link access — `src/lib/share-access-scope.ts`; emitted on every
`/s/*` page and API access decision; writes
`[sal] sal=<token:8> action=access_granted principal=account_holder|learner studentId=<id>`,
`[sal] sal=<token:8> action=access_granted_anon_grace studentId=<id>`,
`[sal] sal=<token:8> action=access_denied_redirect studentId=<id> reason=no_session`,
`[sal] sal=<token:8> action=claim_required studentId=<id> reason=unclaimed`,
`[sal] sal=<token:8> action=ownership_denied principal=<type> ...`,
`[sal] sal=<token:8> action=erasure_suspended studentId=<id>` during active erasure grace),
`vad` (VAD segment-cut lifecycle in `useAudioRecorder` meter RAF — key lines:
`[vad] vad=<segmentId> action=open wbsid=<id> offsetMs=<ms>`,
`[vad] vad=<segmentId> action=cut wbsid=<id> offsetMs=<ms>`,
`[vad] vad=<segmentId> action=cap_force wbsid=<id> offsetMs=<ms>`),
`psc` (per-speaker transcription lane lifecycle in `useRemoteMicRecorders` +
`remote-stream-recorder` + `upload-outbox-instance` transcription enqueue — key lines:
`[psc] psc=<streamId> action=<create|start|stop|dispose|enqueue> wbsid=<id> peer=<peerId> speakerId=<learnerProfileId>`),
`wbp` (WS-B ~1s whiteboard event-batch server persist in `useWhiteboardRecorder` —
key lines:
`[wbp] wbp=<batchSeq> action=append wbsid=<id> from=<n> to=<n>`,
`[wbp] wbp=<batchSeq> action=skip_empty wbsid=<id> from=<n> to=<n>`,
`[wbp] wbp=<batchSeq> action=skip_inflight wbsid=<id>`,
`[wbp] wbp=<batchSeq> action=error wbsid=<id> from=<n> to=<n> status=<code>`),
`wbr` (WS-D ACTIVE session resume hydrate from backend in `useWhiteboardRecorder` —
key line:
`[wbr] wbr=<wbsid> action=hydrate_server events=<n> boardPages=<n> lastPersistedTo=<n> batchSeq=<n>`),
`fzb` (WS-C server-side finalize assembly in `finalizeWhiteboardSessionFromBackend` —
key lines:
`[fzb] fzb=<wbsid> action=assemble batches=<n> segments=<m>`,
`[fzb] fzb=<wbsid> action=end batches=<n> segments=<m> newSegments=<k>`,
`[fzb] fzb=<wbsid> action=idempotent_skip batches=0 segments=0`),
`alr` (durable auth and mail counters — IAC-11 and the pilot caps; one Neon `AuthThrottle` table
via `checkAndIncrementAuthThrottle`. Keys: `ah-login:<normalizedEmail>`,
`tutor-login:<sha256(email)>` (10 attempts per minute),
`outbound-mail:<kind>:<sha256(email)>`, `outbound-mail-ip:<kind>:<sha256(ip)>`,
`update-email:<adminUserId>`, `parent-email-save:<adminUserId>`, `turn-mint:<adminUserId>`.
Key lines:
`[alr] alr=ah-login:<email> action=rate-limited count=<n> retryAfterSec=<s>`,
`[alr] alr=ah-login:<email> action=approaching-limit count=<n>/10`,
`[alr] alr=<scopeKey> action=rate-limited` for tutor login, update email, and parent-email save.
TURN over cap is logged by `avx` as `action=turn_credentials result=capped`.
The session-cleanup cron deletes rows whose window ended more than a day ago:
`[slc] cron=session-cleanup job=throttle_gc deleted=<n>`),
`tfr` (2FA-verify durable rate limiter — IAC-11; Neon-backed `AuthThrottle` table;
key is `2fa-verify:<adminUserId>`; key lines:
`[tfr] tfr=2fa-verify:<id> action=rate-limited count=<n> retryAfterSec=<s>`,
`[tfr] tfr=2fa-verify:<id> action=approaching-limit count=<n>/20`),
`org` (organization membership and visibility — every membership change, schedule-on-behalf, reassignment, and metadata view writes
`[org] org=<organizationId> action=<action> actor=<adminUserId> ...`; the schedule-to-session bridge also logs the appointment id with `wbsid`. A denied org learner page writes `action=student_page_denied`. A removed instructor continuing a live session writes `action=continue_after_removal`),
`clm` (claim invite lifecycle — mint, view, claim, expire, revoke. Closing a leftover spare student writes `[clm] clm=<inviteId> action=spare_student_closed studentId=<id>`),
`oac` (OAuth connect state — Gmail and Calendar. The nonce is the only `state` query value; `returnTo` stays in the signed cookie. Key line:
`[oac] provider=gmail|calendar action=state_issued|state_ok|state_missing|state_mismatch|state_expired|session_mismatch adminUserId=<id>`),
`txc` (transcription chunk — `[txc] wbsid=<id> action=silence_dropped part=<n/n> reason=<code>` when a silence cliché is discarded instead of stored; consent refusals stay `action=refused`; an ACTIVE-session enqueue over the 5× AI backstop writes `[txc] wbsid=<id> action=refused reason=backstop surface=enqueue`. Full action list is in AGENTS.md), and
the component-specific ones in `useAudioRecorder` (`aud=`).

### Whiteboard per-page viewport (`pvs`, Phase 5 task 8)

Per-tab pan/zoom lives on `WhiteboardBoardDocumentV1.pageList[].viewState`
(sessionStorage draft, IndexedDB checkpoint, server checkpoint — same JSON
document). Tutor flush triggers: **page switch** (debounced preflush + explicit
capture), **~200ms debounce** after interactive viewport/`onChange`, **tab hide /
pagehide / beforeunload** (best-effort). Live sync uses an immediate encrypted
`kind: "pageViewState"` envelope in parallel with v3 full-document broadcasts;
students apply tutor patches only.

### WS-C — two-path finalize (server vs in-live client flush)

| Entry | Path |
|---|---|
| Roster / gate **End and review** | `finalizeWhiteboardSessionFromBackend` assembles `WhiteboardEventBatch` + `SessionRecording` rows → delegates to `endWhiteboardSession` → navigate with `initialMode=review` (no live workspace mount) |
| In-live **End session** | Client flush (outbox drain + optional events upload + snapshot) → `finalizeWhiteboardSessionFromBackend` with overrides → shell `onSessionEnded()` → review |
| Legacy deep link `?intent=endreview` | Feature-flagged off (`LEGACY_INTENT_ENDREVIEW_AUTO_END`); was client auto-end on mount |

```
[Backend batches + SessionRecording] ──► finalizeWhiteboardSessionFromBackend (fzb)
                                              │
                                              ▼
                                    endWhiteboardSession (transaction)
                                              │
                    ┌─────────────────────────┴─────────────────────────┐
                    ▼                                                   ▼
         Roster/gate: router → review SSR              In-live: onSessionEnded → review overlay
```

---

## Where to look first when something breaks

| Symptom | Probably here |
|---|---|
| Tutor reports "lost a session" | `WhiteboardWorkspaceClient.handleEndSession` step ordering, `drainOutboxOrTimeout` timeout, atomic-action server logs grepped by `wbsid=` |
| "Recording pill says off but I'm recording" | FSM inputs at the top of `WhiteboardWorkspaceClient` — usually `everHadParticipants` not latched, or `inputStreams` missing |
| "End button is grey forever" | `inFlightStreamCount` from the outbox observer; check `obx=` lines for permanent failure |
| "Tab died mid-recording — audio gone" | `dft=` lines + `tutoring-notes-recording-draft` IDB; on the next workspace load the draft is enqueued into the outbox automatically (WS-B, no Keep/Discard click; `dft=… recover-and-enqueue` log line) and the info banner `wb-audio-draft-recovery-banner` says so. If the enqueue failed the draft stays in IDB and the next load retries |
| "Replay/preview shows blank canvas" | `parseEventLogBySchema` rejected the log (schema version), or `restoreElements` failed; check the replay/`pvw=` console lines |
| "Snapshot link is missing on the share page" | Best-effort by design. Grep `snp=` lines in the workspace console for the skip reason; null means End succeeded without a snapshot |
| "Group session paused even though one student is still here" | FSM input `participants` — make sure the sync layer is putting peer ids in, and `participants.size >= 1` for non-paused state |

---

## When picking up recorder work mid-feature

1. Read this doc top to bottom.
2. Read the master plan
   (`~/.cursor/plans/tutoring_notes_pilot_ready_master_plan_*.plan.md`)
   — the Status section tells you which pillars are shipped.
3. Read the most recent `docs/PHASE-*-STATUS.md` for the current
   phase.
4. Run `npx jest` to know your baseline.
5. Update the STATUS doc as you finish each sub-phase.
