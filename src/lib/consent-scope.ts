/**
 * Consent reads and guards — Gate B2 parent privacy consent.
 *
 * This is the one module that reads the ConsentRecord table (guarded by
 * consent-guards.test.ts). Session enforcement asks `resolveSessionCapabilities`;
 * a self-learner uses the same effective toggles as everyone else.
 *
 * Schema writes (ConsentRecord, SessionConsentSnapshot) were never flag-gated:
 * we always collect consent data and freeze snapshots at session creation.
 *
 * Log prefix: [cns] (see AGENTS.md § Conventions)
 *
 * SERVER-ONLY: never import on the client.
 */

import type { Prisma } from "@prisma/client";
import { notFound } from "next/navigation";
import { db, withDbRetry } from "@/lib/db";
import {
  deriveSessionCapabilities,
  type CapabilitySessionMode,
  type SessionCapabilities,
  type SessionCapabilityInput,
} from "@/lib/recording/session-capabilities";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ConsentPermission =
  | "allowAudioRecording"
  | "allowWhiteboardRecording"
  /** Dormant — schema retained; not enforced in product paths pending WB-NOTES-EMAIL-SUBSCRIPTION-REFRAME. */
  | "allowNoteSending"
  | "allowMessaging"
  | "allowVideoRecording"
  | "allowLiveSession"
  /** CC-1 — a ConsentRecord must exist before session create/start (record existence, not permission value). */
  | "consentRecord";

/**
 * Thrown when a required consent is not present.
 * Maps to HTTP 403 in route error handlers.
 */
export class ConsentError extends Error {
  constructor(
    public readonly permission: ConsentPermission,
    message?: string
  ) {
    super(message ?? `${permission} not consented for this session`);
    this.name = "ConsentError";
  }
}

// ---------------------------------------------------------------------------
// effectiveConsentToggles
// ---------------------------------------------------------------------------

/** Parent or self-learner ceiling. */
export type ConsentToggleCeiling = {
  allowLiveSession: boolean;
  allowAudioRecording: boolean;
  allowWhiteboardRecording: boolean;
  allowNoteSending: boolean;
};

/** Child floor. A missing field is not a restriction. */
export type ConsentToggleRestriction = {
  restrictLiveSession?: boolean | null;
  restrictAudioRecording?: boolean | null;
  restrictWhiteboardRecording?: boolean | null;
  restrictNoteSending?: boolean | null;
};

/**
 * effective = ceiling AND NOT restriction.
 * createSessionConsentSnapshot freezes this combination for every learner,
 * including a self-learner.
 */
export function effectiveConsentToggles(
  record: ConsentToggleCeiling,
  restriction: ConsentToggleRestriction | null | undefined
): ConsentToggleCeiling {
  return {
    allowLiveSession:
      record.allowLiveSession && !(restriction?.restrictLiveSession ?? false),
    allowAudioRecording:
      record.allowAudioRecording && !(restriction?.restrictAudioRecording ?? false),
    allowWhiteboardRecording:
      record.allowWhiteboardRecording &&
      !(restriction?.restrictWhiteboardRecording ?? false),
    allowNoteSending:
      record.allowNoteSending && !(restriction?.restrictNoteSending ?? false),
  };
}

// ---------------------------------------------------------------------------
// createSessionConsentSnapshot
// ---------------------------------------------------------------------------

export type FreezeConsentSnapshotResult =
  | { outcome: "unclaimed" }
  | { outcome: "no_record" }
  | {
      outcome: "frozen";
      created: boolean;
      before: ConsentToggleCeiling | null;
      after: ConsentToggleCeiling;
      consentRecordId: string;
      consentRecordVersion: number;
      learnerProfileId: string;
    };

/**
 * The one writer of SessionConsentSnapshot (plan § 2.6). Reads the session's learner and
 * owner through `tx`, resolves the live effective consent, and UPSERTS the snapshot row:
 * creates it if missing, else overwrites the record pointer, the four switches and `frozenAt`.
 * Writes nothing and returns `unclaimed` / `no_record` when there is nothing to freeze.
 *
 * Callers: session create, Start (after its conditional update) and the End paths (a PENDING
 * session, after the `count === 1` gate). Call INSIDE the caller's transaction.
 * `now` is always real server time, never a back-dated reaper instant (SF-F).
 */
export async function freezeConsentSnapshotTx(
  tx: Prisma.TransactionClient,
  whiteboardSessionId: string,
  now: Date
): Promise<FreezeConsentSnapshotResult> {
  const sessionRow = await tx.whiteboardSession.findUnique({
    where: { id: whiteboardSessionId },
    select: {
      adminUserId: true,
      studentId: true,
      startedAt: true,
      student: {
        select: { adminUserId: true, organizationId: true, learnerProfileId: true },
      },
    },
  });
  const learnerProfileId = sessionRow?.student?.learnerProfileId ?? null;
  if (!sessionRow || !learnerProfileId) return { outcome: "unclaimed" };

  const effective = await resolveEffectiveConsentForStudent(
    learnerProfileId,
    sessionRow.student,
    sessionRow.adminUserId,
    tx
  );
  if (!effective) return { outcome: "no_record" };

  const after: ConsentToggleCeiling = {
    allowLiveSession: effective.allowLiveSession,
    allowAudioRecording: effective.allowAudioRecording,
    allowWhiteboardRecording: effective.allowWhiteboardRecording,
    allowNoteSending: effective.allowNoteSending,
  };
  const previous = await tx.sessionConsentSnapshot.findUnique({
    where: { whiteboardSessionId },
    select: {
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
    },
  });
  const frozen = {
    ...after,
    consentRecordId: effective.id,
    consentRecordVersion: effective.version,
    frozenAt: now,
  };
  const copies = {
    tombstonedSessionId: whiteboardSessionId,
    tombstonedStudentId: sessionRow.studentId,
    sessionStartedAt: sessionRow.startedAt,
  };
  await tx.sessionConsentSnapshot.upsert({
    where: { whiteboardSessionId },
    create: { whiteboardSessionId, ...copies, ...frozen },
    update: { ...copies, ...frozen },
  });

  return {
    outcome: "frozen",
    created: previous === null,
    before: previous,
    after,
    consentRecordId: effective.id,
    consentRecordVersion: effective.version,
    learnerProfileId,
  };
}

/**
 * Freeze the consent snapshot for a session being created.
 *
 * Must be called INSIDE the same db.$transaction as the WhiteboardSession row
 * insert so the session and snapshot are atomic. Skips (logs, never throws)
 * an unclaimed learner or one with no effective record.
 *
 * effective = ceiling AND NOT child_restriction, including a self-learner.
 */
export async function createSessionConsentSnapshot(
  tx: Prisma.TransactionClient,
  whiteboardSessionId: string
): Promise<void> {
  const result = await freezeConsentSnapshotTx(tx, whiteboardSessionId, new Date());
  if (result.outcome !== "frozen") {
    console.log(
      `[cns] wbsid=${whiteboardSessionId} action=snapshot_skipped reason=${result.outcome}`
    );
    return;
  }
  console.log(
    `[cns] wbsid=${whiteboardSessionId} action=consent_frozen consentRecordId=${result.consentRecordId} version=${result.consentRecordVersion} learnerProfileId=${result.learnerProfileId} allowLiveSession=${result.after.allowLiveSession} allowAudio=${result.after.allowAudioRecording} allowWB=${result.after.allowWhiteboardRecording} allowNotes=${result.after.allowNoteSending}`
  );
}

/** `live:on,audio:off,wb:on,notes:on` — the `[cns]` before/after token. */
export function formatConsentToggles(t: ConsentToggleCeiling | null): string {
  if (!t) return "none";
  const f = (v: boolean) => (v ? "on" : "off");
  return `live:${f(t.allowLiveSession)},audio:${f(t.allowAudioRecording)},wb:${f(t.allowWhiteboardRecording)},notes:${f(t.allowNoteSending)}`;
}

/** The `[cns]` `changed=` token: which switches differ between two freezes (`live,audio,wb,notes`), or `none`. */
export function changedConsentToggleKeys(
  before: ConsentToggleCeiling | null,
  after: ConsentToggleCeiling
): string {
  if (!before) return "none";
  const keys: Array<[keyof ConsentToggleCeiling, string]> = [
    ["allowLiveSession", "live"],
    ["allowAudioRecording", "audio"],
    ["allowWhiteboardRecording", "wb"],
    ["allowNoteSending", "notes"],
  ];
  const changed = keys.filter(([k]) => before[k] !== after[k]).map(([, label]) => label);
  return changed.length > 0 ? changed.join(",") : "none";
}

/**
 * End of a session that never started (still PENDING under the session row lock): the live
 * effective record at End becomes the frozen snapshot (plan R1, § 2.6). Call only AFTER the End's
 * conditional update changed exactly one row, inside the same transaction.
 * `serverNow` is real server time, never the back-dated `endedAt` a reaper passes (SF-F).
 */
export async function freezeConsentSnapshotAtEndTx(
  tx: Prisma.TransactionClient,
  whiteboardSessionId: string,
  serverNow: Date,
  source: "end" | "stale"
): Promise<void> {
  const result = await freezeConsentSnapshotTx(tx, whiteboardSessionId, serverNow);
  if (result.outcome !== "frozen") {
    console.log(
      `[cns] wbsid=${whiteboardSessionId} action=snapshot_skipped reason=${result.outcome} source=${source}`
    );
    return;
  }
  console.log(
    `[cns] wbsid=${whiteboardSessionId} action=frozen_at_end source=${source} created=${result.created} before=${formatConsentToggles(result.before)} after=${formatConsentToggles(result.after)} consentRecordId=${result.consentRecordId} version=${result.consentRecordVersion}`
  );
}

// ---------------------------------------------------------------------------
// assertOwnsConsentRecord
// ---------------------------------------------------------------------------

/**
 * Assert that the AccountHolder owns the given ConsentRecord.
 * Returns the ConsentRecord on success; calls notFound() on failure.
 *
 * Cross-tenant guard: setByAccountHolderId must equal the requesting
 * AccountHolder's id.
 */
export async function assertOwnsConsentRecord(
  accountHolderId: string,
  consentRecordId: string
) {
  const record = await withDbRetry(
    () =>
      db.consentRecord.findUnique({
        where: { id: consentRecordId },
        include: {
          learnerProfile: {
            select: { accountHolderId: true, tombstonedAt: true },
          },
        },
      }),
    { label: "assertOwnsConsentRecord" }
  );

  if (
    !record ||
    record.learnerProfile.accountHolderId !== accountHolderId ||
    record.learnerProfile.tombstonedAt
  ) {
    console.error(
      `[cns] cns=${consentRecordId} action=assert_owns_denied accountHolderId=${accountHolderId}`
    );
    notFound();
  }

  return record;
}

export type ConsentOwner = {
  adminUserId: string | null;
  organizationId: string | null;
};

/** One owner rule. Organization wins when set; otherwise the tutor on the student. */
export function consentOwnerFromStudent(student: {
  adminUserId: string | null;
  organizationId: string | null;
}): ConsentOwner | null {
  if (student.organizationId) {
    return { adminUserId: null, organizationId: student.organizationId };
  }
  if (student.adminUserId) {
    return { adminUserId: student.adminUserId, organizationId: null };
  }
  return null;
}

function consentRecordOwnerWhere(
  learnerProfileId: string,
  owner: { adminUserId?: string | null; organizationId?: string | null }
) {
  const adminUserId = owner.adminUserId ?? null;
  const organizationId = owner.organizationId ?? null;
  if ((adminUserId && organizationId) || (!adminUserId && !organizationId)) {
    throw new Error("consent_owner_required");
  }
  if (organizationId) {
    return {
      learnerProfileId,
      organizationId,
      adminUserId: null,
    };
  }
  return {
    learnerProfileId,
    adminUserId,
  };
}

type ConsentReadClient = Prisma.TransactionClient;

type ConsentRecordLookup = {
  learnerProfileId: string;
  adminUserId?: string | null;
  organizationId?: string | null;
};

type LatestConsentRecord = ConsentToggleCeiling & { id: string; version: number };

/** The one ConsentRecord read. Both resolvers below call this. */
async function findLatestConsentRecord(
  input: ConsentRecordLookup,
  client: ConsentReadClient
): Promise<LatestConsentRecord | null> {
  return client.consentRecord.findFirst({
    where: consentRecordOwnerWhere(input.learnerProfileId, input),
    orderBy: { version: "desc" },
    select: {
      id: true,
      version: true,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
    },
  });
}

/**
 * Owner on the student when one is set, otherwise the fallback tutor.
 * Then the latest effective consent for that owner.
 * Pass `client` inside a transaction. Otherwise the read is retried.
 */
export async function resolveEffectiveConsentForStudent(
  learnerProfileId: string,
  student: {
    adminUserId: string | null;
    organizationId: string | null;
  } | null,
  fallbackAdminUserId: string | null,
  client?: ConsentReadClient,
  label?: string
): Promise<LatestConsentRecord | null> {
  const owner =
    (student ? consentOwnerFromStudent(student) : null) ??
    (fallbackAdminUserId ? { adminUserId: fallbackAdminUserId, organizationId: null } : null);
  if (!owner) return null;

  const input: ConsentRecordLookup = {
    learnerProfileId,
    adminUserId: owner.adminUserId,
    organizationId: owner.organizationId,
  };
  if (client) return resolveEffectiveRecordedConsent(input, client);
  return withDbRetry(() => resolveEffectiveRecordedConsent(input), {
    label: label ?? "resolveEffectiveConsentForStudent",
  });
}

/**
 * Latest ConsentRecord for exactly one owner, combined with ConsentRestriction.
 * Returns id and version so a snapshot can point at the row it froze.
 */
export async function resolveEffectiveRecordedConsent(
  input: ConsentRecordLookup,
  client: ConsentReadClient = db as unknown as ConsentReadClient
): Promise<LatestConsentRecord | null> {
  const record = await findLatestConsentRecord(input, client);
  if (!record) return null;
  const restriction = await client.consentRestriction.findUnique({
    where: { learnerProfileId: input.learnerProfileId },
  });
  return {
    id: record.id,
    version: record.version,
    ...effectiveConsentToggles(record, restriction),
  };
}

/** One owner's latest ConsentRecord, raw (ceiling only: ConsentRestriction is not applied). */
export type LatestConsentPerOwnerRow = ConsentToggleCeiling & {
  id: string;
  version: number;
  adminUserId: string | null;
  organizationId: string | null;
};

/**
 * Every ConsentRecord the learner has, reduced to the newest row per tutor and per organization
 * (tutors first, then organizations; ties keep the first row read). The one read behind the child
 * consent screen, which ANDs the ceilings across owners; moved here from child-consent.ts so no
 * file outside this module queries the table (consent single resolver guard, § 6i).
 * Display per owner is C7; this read is behavior-preserving.
 */
export async function readLatestConsentPerOwner(
  learnerProfileId: string,
  client: ConsentReadClient = db as unknown as ConsentReadClient
): Promise<LatestConsentPerOwnerRow[]> {
  const rows = await client.consentRecord.findMany({
    where: { learnerProfileId },
    select: {
      id: true,
      version: true,
      adminUserId: true,
      organizationId: true,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
    },
  });
  const byTutor = new Map<string, LatestConsentPerOwnerRow>();
  const byOrg = new Map<string, LatestConsentPerOwnerRow>();
  for (const row of rows) {
    if (row.adminUserId) {
      const prev = byTutor.get(row.adminUserId);
      if (!prev || row.version > prev.version) byTutor.set(row.adminUserId, row);
    } else if (row.organizationId) {
      const prev = byOrg.get(row.organizationId);
      if (!prev || row.version > prev.version) byOrg.set(row.organizationId, row);
    }
  }
  return [...byTutor.values(), ...byOrg.values()];
}

// ---------------------------------------------------------------------------
// resolveSessionCapabilities (server projection of deriveSessionCapabilities)
// ---------------------------------------------------------------------------

/** Where the toggles behind a session's capabilities came from. Logged as `source=`. */
type CapabilitySource = "snapshot" | "live" | "legacy_unclaimed" | "fail_closed";

/** Legacy unclaimed sessions (no snapshot, no learner profile): nothing is restricted, as before. */
const ALL_CONSENT_ON: ConsentToggleCeiling = {
  allowLiveSession: true,
  allowAudioRecording: true,
  allowWhiteboardRecording: true,
  allowNoteSending: true,
};

/** The four consent switches, as a Prisma select on a snapshot or record. */
const CONSENT_TOGGLES_SELECT = {
  allowLiveSession: true,
  allowAudioRecording: true,
  allowWhiteboardRecording: true,
  allowNoteSending: true,
} as const;

/** Fail closed with no new constant: every switch off, in person, notes forbidden. */
const FAIL_CLOSED_INPUT: SessionCapabilityInput = {
  hasConsentSnapshot: true,
  toggles: { audio: false, whiteboard: false, notes: false },
  sessionMode: "IN_PERSON",
  notesForbidden: true,
};

/**
 * The one server answer to "what may this session capture, transcribe, draft and replay".
 * One read of the session; every server gate calls this instead of reading toggles.
 *
 * Toggles come from:
 *   - the frozen snapshot once the session is past PENDING;
 *   - the LIVE effective record (ceiling AND NOT child restriction) while PENDING, so a parent who
 *     changes a switch after the tutor opened the room is respected immediately (plan § 2.6). If the
 *     live record has gone, a frozen snapshot still answers;
 *   - no snapshot, claimed learner: the live record (a missing snapshot is neither allow nor deny);
 *   - no snapshot, unclaimed learner: everything on (legacy compatibility, as before);
 *   - no record at all, or the session is missing: fail closed.
 *
 * Pass `client` inside a transaction. Otherwise the session read is retried.
 * `opts.sessionMode` replaces the stored mode: the stored column defaults to LIVE before Start, so a PENDING
 * reader that must not assume a mode passes `UNKNOWN`.
 * Does not throw on denial: callers log and skip.
 */
export async function resolveSessionCapabilities(
  whiteboardSessionId: string,
  client?: ConsentReadClient,
  opts?: { sessionMode?: CapabilitySessionMode }
): Promise<SessionCapabilities> {
  return (await resolveSessionCapabilityContext(whiteboardSessionId, client, opts)).capabilities;
}

/** The capabilities a session's toggles give in `sessionMode`. The one projection behind every resolver answer. */
export function capabilitiesFromConsentToggles(
  toggles: ConsentToggleCeiling,
  sessionMode: CapabilitySessionMode,
  notesForbidden: boolean
): SessionCapabilities {
  return deriveSessionCapabilities({
    hasConsentSnapshot: true,
    toggles: {
      audio: toggles.allowAudioRecording,
      whiteboard: toggles.allowWhiteboardRecording,
      notes: toggles.allowNoteSending,
    },
    sessionMode,
    notesForbidden,
  });
}

/**
 * The capabilities the session's FROZEN snapshot gives, or null when there is no snapshot (or no session).
 * The board purge reads only this: a missing snapshot is "unknown", never "persist is false", so the
 * purge can never delete on a fail-closed or live-record answer (plan § 3.3 step 1).
 */
export async function resolveFrozenSessionCapabilities(
  whiteboardSessionId: string,
  client?: ConsentReadClient
): Promise<SessionCapabilities | null> {
  const readSession = (c: ConsentReadClient) =>
    c.whiteboardSession.findUnique({
      where: { id: whiteboardSessionId },
      select: {
        sessionMode: true,
        notesForbidden: true,
        consentSnapshot: { select: CONSENT_TOGGLES_SELECT },
      },
    });
  const row = client
    ? await readSession(client)
    : await withDbRetry(() => readSession(db as unknown as ConsentReadClient), {
        label: "resolveFrozenSessionCapabilities.session",
      });
  return frozenCapabilitiesFromRow(row);
}

/** The one projection of a session row's frozen snapshot: null when the row or its snapshot is absent. */
function frozenCapabilitiesFromRow(
  row: {
    sessionMode: string;
    notesForbidden: boolean;
    consentSnapshot: ConsentToggleCeiling | null;
  } | null
): SessionCapabilities | null {
  if (!row?.consentSnapshot) return null;
  return capabilitiesFromConsentToggles(
    row.consentSnapshot,
    row.sessionMode === "IN_PERSON" ? "IN_PERSON" : "LIVE",
    row.notesForbidden
  );
}

/**
 * {@link resolveFrozenSessionCapabilities} for many sessions in ONE read. The replay-access function is its
 * reader (`replay-access.ts`, plan § 2.9): replay after End follows the frozen snapshot only.
 *
 * One entry per session that exists: its frozen capabilities (using the session's stored `sessionMode`, so an
 * in-person session has `replay.audio` false), or `null` when it has no snapshot. A session that does not exist
 * has NO entry, which is how the caller tells a missing session from a legacy one. Never reads the live record.
 */
export async function resolveFrozenSessionCapabilitiesBatch(
  whiteboardSessionIds: readonly string[],
  client?: ConsentReadClient
): Promise<Map<string, SessionCapabilities | null>> {
  const result = new Map<string, SessionCapabilities | null>();
  const ids = [...new Set(whiteboardSessionIds)];
  if (ids.length === 0) return result;
  const readSessions = (c: ConsentReadClient) =>
    c.whiteboardSession.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        sessionMode: true,
        notesForbidden: true,
        consentSnapshot: { select: CONSENT_TOGGLES_SELECT },
      },
    });
  const rows = client
    ? await readSessions(client)
    : await withDbRetry(() => readSessions(db as unknown as ConsentReadClient), {
        label: "resolveFrozenSessionCapabilitiesBatch.sessions",
      });
  for (const row of rows) result.set(row.id, frozenCapabilitiesFromRow(row));
  return result;
}

/**
 * `resolveSessionCapabilities` plus the org `notesForbidden` flag it already reads. The per-lane server gates need
 * the flag only to NAME a refusal (`notes_forbidden` vs `notes_off`); the capabilities already treat the two alike.
 * A missing session fails closed and reports `notesForbidden: true`, like the capabilities it derives from.
 */
export async function resolveSessionCapabilityContext(
  whiteboardSessionId: string,
  client?: ConsentReadClient,
  opts?: { sessionMode?: CapabilitySessionMode }
): Promise<{ capabilities: SessionCapabilities; notesForbidden: boolean }> {
  const readSession = (c: ConsentReadClient) =>
    c.whiteboardSession.findUnique({
      where: { id: whiteboardSessionId },
      select: {
        sessionPhase: true,
        sessionMode: true,
        notesForbidden: true,
        consentSnapshot: { select: CONSENT_TOGGLES_SELECT },
        student: {
          select: { adminUserId: true, organizationId: true, learnerProfileId: true },
        },
      },
    });
  const row = client
    ? await readSession(client)
    : await withDbRetry(() => readSession(db as unknown as ConsentReadClient), {
        label: "resolveSessionCapabilities.session",
      });

  const log = (
    capabilities: SessionCapabilities,
    source: CapabilitySource,
    online: boolean | "n/a",
    notesForbidden: boolean
  ) => {
    console.log(
      `[cns] wbsid=${whiteboardSessionId} action=capabilities_resolved audio=${capabilities.audio.mode} wb=${capabilities.whiteboard.persist} notes=${capabilities.notes.draft} online=${online} mic=${capabilities.mic.acquire} source=${source}`
    );
    return { capabilities, notesForbidden };
  };

  if (!row) {
    return log(deriveSessionCapabilities(FAIL_CLOSED_INPUT), "fail_closed", "n/a", true);
  }

  const learnerProfileId = row.student?.learnerProfileId ?? null;
  let toggles: ConsentToggleCeiling | null = null;
  let source: CapabilitySource = "snapshot";

  if (row.consentSnapshot && row.sessionPhase !== "PENDING") {
    toggles = row.consentSnapshot;
  } else if (learnerProfileId) {
    const live = await resolveEffectiveConsentForStudent(
      learnerProfileId,
      row.student,
      null,
      client,
      "resolveSessionCapabilities.record"
    );
    if (live) {
      toggles = live;
      source = "live";
    } else if (row.consentSnapshot) {
      toggles = row.consentSnapshot;
    }
  } else if (row.consentSnapshot) {
    toggles = row.consentSnapshot;
  } else {
    toggles = ALL_CONSENT_ON;
    source = "legacy_unclaimed";
  }

  if (!toggles) {
    return log(deriveSessionCapabilities(FAIL_CLOSED_INPUT), "fail_closed", "n/a", true);
  }

  const capabilities = capabilitiesFromConsentToggles(
    toggles,
    opts?.sessionMode ?? (row.sessionMode === "IN_PERSON" ? "IN_PERSON" : "LIVE"),
    row.notesForbidden
  );
  return log(capabilities, source, toggles.allowLiveSession, row.notesForbidden);
}