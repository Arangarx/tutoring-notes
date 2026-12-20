#!/usr/bin/env node
/**
 * Map a git diff (or explicit tags) → selective wb jest + Playwright commands.
 *
 * Usage:
 *   node scripts/wb-test-select.cjs [--base REF] [--tags @wb-graph ...] [--run]
 *   npm run test:wb-affected -- --base origin/v1-redesign
 *   npm run test:wb-playwright:tags -- @wb-graph @wb-recording
 *
 * Merge policy (see `.cursor/rules/test-selection.mdc`):
 *   - Small feature branch: affected tags only (+ adjacency expansion).
 *   - Into v1-redesign: affected; full suite when wave is large or touch is broad.
 *   - Into master: always full (`npm run test:wb-sync` + jest regression + next build).
 */
const { execSync, spawnSync } = require("node:child_process");
const path = require("node:path");

const TAG = {
  WB_SYNC: "@wb-sync",
  WB_STROKES: "@wb-strokes",
  WB_VIEWPORT: "@wb-viewport",
  WB_ASSETS: "@wb-assets",
  WB_PRESENCE: "@wb-presence",
  WB_GRAPH: "@wb-graph",
  WB_RECORDING: "@wb-recording",
  WB_CHROME: "@wb-chrome",
  WB_AV: "@wb-av",
  ORG: "@org",
  WB_CONSENT: "@wb-consent",
  SEC: "@sec",
};

const TAG_ADJACENCY = {
  [TAG.WB_SYNC]: [],
  [TAG.WB_STROKES]: [TAG.WB_SYNC],
  [TAG.WB_VIEWPORT]: [TAG.WB_SYNC, TAG.WB_STROKES],
  [TAG.WB_ASSETS]: [TAG.WB_SYNC, TAG.WB_STROKES],
  [TAG.WB_PRESENCE]: [TAG.WB_SYNC, TAG.WB_AV],
  [TAG.WB_GRAPH]: [TAG.WB_SYNC, TAG.WB_STROKES],
  [TAG.WB_RECORDING]: [TAG.WB_SYNC, TAG.WB_PRESENCE],
  [TAG.WB_CHROME]: [TAG.WB_SYNC],
  [TAG.WB_AV]: [TAG.WB_SYNC, TAG.WB_PRESENCE],
  [TAG.ORG]: [TAG.WB_PRESENCE],
  [TAG.WB_CONSENT]: [TAG.WB_RECORDING, TAG.WB_PRESENCE, TAG.WB_SYNC],
  [TAG.SEC]: [],
};

/** Changed path → tags (union). Order: more specific rules first. */
const PATH_RULES = [
  {
    re: /src\/lib\/av\/turn-ice-servers\.ts/,
    tags: [TAG.SEC, TAG.WB_AV],
  },
  {
    re: /pilot-ai-cap-session|pilot-turn-cap-session|open-room-no-js|send-update-email-limits|ah-signup-mail-cap|src\/lib\/pilot-caps\.ts|src\/lib\/update-email-recipients\.ts|src\/lib\/auth-rate-limit\.ts|src\/lib\/observability\/cost-events\.ts/,
    tags: [TAG.SEC],
  },
  {
    // Consent matrix (consent-wave-plan § 6): the consent/entry/purge/reaper modules, the
    // shared C0 test infra (blob harness, seams, helpers, test routes) and the consent specs.
    // consent-scope.ts also matches the @wb-recording rule below; tags are a union.
    re: /src\/lib\/consent-scope\.ts|session-capabilities|consent-toggle-copy|schedule-bridge|stale-session-stamp|replay-access|transcript-store|transcribe-sweep|session-cleanup|board-purge|consent-reaper|\/join-timer\/|useLiveAvCoordinator|endWhiteboardSession|src\/lib\/test-seams|src\/lib\/blob-list|src\/lib\/blob-harness|src\/app\/api\/test\/(?:seams|blob)\/|tests\/helpers\/(?:consent-harness|consent-db-oracle|get-user-media-spy|relay-probe)|tests\/integration\/(?:wb-)?consent-|wb-student-delete-blobs/,
    tags: [TAG.WB_CONSENT],
  },
  {
    re: /wb-transcription-language-notice|TranscriptionLanguageNotice/i,
    tags: [TAG.WB_RECORDING, TAG.WB_CHROME],
  },
  {
    re: /GraphEmbeddable|graph-state|graph-persist|insert-asset/i,
    tags: [TAG.WB_GRAPH],
  },
  {
    re: /lifecycle-machine|recording\/|upload-outbox|WhiteboardWorkspaceAudioBridge/i,
    tags: [TAG.WB_RECORDING],
  },
  {
    re: /SessionReviewMode|wb-session-review-transcript/,
    tags: [TAG.WB_RECORDING, TAG.WB_CHROME],
  },
  {
    re: /src\/lib\/consent-scope\.ts|src\/lib\/share\/loadWhiteboardReplayIdsForNotes\.ts|src\/components\/notes\/ParentShareNoteCard\.tsx|src\/app\/account\/children\/.*\/notes\/|wb-self-learner-audio-off/,
    tags: [TAG.WB_RECORDING],
  },
  {
    re: /src\/components\/whiteboard\/chrome\/WbModifierHints\./,
    tags: [TAG.WB_CHROME],
  },
  {
    // Theme and token CSS. Contrast specs are @wb-chrome; a token edit must select them.
    re: /src\/styles\/[^/]+\.css|src\/app\/globals\.css/,
    tags: [TAG.WB_CHROME],
  },
  {
    re: /useLiveAV|peer-mesh|mic-recorder|WbAVCluster|AVTile/i,
    tags: [TAG.WB_AV, TAG.WB_PRESENCE],
  },
  {
    re: /whiteboard-chrome|WbActionSheet|BoardTabStrip|mynk-wb-|wb-chrome/i,
    tags: [TAG.WB_CHROME],
  },
  {
    re: /student-detail-view|StudentCriticalCard|StudentAccountSharing|StudentDetailShell|StudentSessionDisclosures|ActiveWhiteboardSessionsList|EndedUnsavedSessionsList|admin-student-detail-stage6|admin\/students\/\[id\]\/(?:page|account|notes)/,
    tags: [TAG.WB_CHROME],
  },
  {
    re: /calendar-sync-badge|calendar-oauth-connect|CalendarIntegrationsPanel|calendar-oauth-return|scheduled-session-utc/i,
    tags: [TAG.WB_CHROME],
  },
  {
    re: /visible-viewport|measure-visible-viewport|content-view-center|peer-viewport-scene-rect|ghost-viewport|ghost-freeze|useViewportWireBroadcast|WbGhostViewportOverlay|WbRecenterViewButton|wb-tutor-recenter|wb-ghost-viewport/i,
    tags: [TAG.WB_VIEWPORT, TAG.WB_PRESENCE, TAG.WB_CHROME],
  },
  {
    re: /viewport-align|pageViewState|followTutor|useStudentWhiteboardCanvas|useCollaboratorLiveCursors|wb-replay-camera-fit|ReplayCameraFit/i,
    tags: [TAG.WB_VIEWPORT],
  },
  {
    re: /locked-view-gesture-guard|WbViewLockedIndicator|wb-student-view-lock/i,
    tags: [TAG.WB_VIEWPORT],
  },
  {
    re: /PdfImage|snapshot-png|ensure-native-image|hydrate-remote/i,
    tags: [TAG.WB_ASSETS],
  },
  {
    // Tutor/join/learner token mint for client-direct whiteboard blobs (consent wave W19).
    re: /src\/app\/api\/upload\/blob\/|src\/lib\/whiteboard-scope\.ts/,
    tags: [TAG.WB_ASSETS],
  },
  {
    re: /sync-client|whiteboard\/sync|wb-e2e-scene|apply-reconciled|wb-relay/i,
    tags: [TAG.WB_SYNC, TAG.WB_STROKES],
  },
  {
    re: /tests\/integration\/wb-student-exit-rejoin/i,
    tags: [TAG.WB_PRESENCE, TAG.WB_AV],
  },
  {
    re: /tests\/integration\/wb-av-mesh/i,
    tags: [TAG.WB_AV, TAG.WB_PRESENCE],
  },
  {
    re: /tests\/integration\/wb-chrome/i,
    tags: [TAG.WB_CHROME],
  },
  {
    re: /tests\/integration\/wb-session-lifecycle/i,
    tags: [TAG.WB_PRESENCE, TAG.WB_SYNC, TAG.WB_CHROME, TAG.WB_AV],
  },
  {
    re: /wb-org-removal|WbOrgForceEndPill|org-force-end-touch|stale-session-stamp/i,
    tags: [TAG.WB_CHROME, TAG.WB_PRESENCE],
  },
  {
    re: /src\/components\/org\/|src\/lib\/org-|src\/app\/admin\/organization\/|src\/app\/admin\/orgs\/|src\/lib\/scheduling\/|src\/app\/admin\/schedule\/|src\/app\/admin\/students\/page\.tsx|src\/components\/admin\/StudentsRoster\.tsx|src\/components\/LinkRow\.tsx|wb-org-link-row|org-learner-page-scope/,
    tags: [TAG.ORG],
  },
  {
    re: /wb-org-booking|org-session-access|OrgSchedulePanel|org-booking-bridge/i,
    tags: [TAG.WB_PRESENCE],
  },
  {
    re: /wb-org-qol-bridge|wb-adhoc-session-list|schedule-bridge|upcoming-sessions|JoinScheduledSession|openScheduledWhiteboardSession/i,
    tags: [TAG.WB_SYNC, TAG.WB_PRESENCE, TAG.WB_CHROME],
  },
  {
    re: /wb-child-home|child-home-actions|child-consent|src\/app\/join\/page/i,
    tags: [TAG.WB_PRESENCE],
  },
  {
    // Session lifecycle: /join/, waiting-room overlay, SessionParticipant, phase gate
    re: /WaitingRoomOverlay|sessionPhase|startWhiteboardSession|JoinAuthGate|SessionParticipant|join-timer|WbSessionPhase/i,
    tags: [TAG.WB_PRESENCE, TAG.WB_SYNC],
  },
  {
    re: /WhiteboardWorkspaceClient/i,
    tags: [TAG.WB_SYNC],
  },
  {
    re: /src\/lib\/whiteboard\/|src\/components\/whiteboard\//i,
    tags: [TAG.WB_SYNC],
  },
];

function parseArgs(argv) {
  const out = { base: "HEAD~1", tags: [], run: false, jest: true, playwright: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--run") out.run = true;
    else if (a === "--no-jest") out.jest = false;
    else if (a === "--no-playwright") out.playwright = false;
    else if (a === "--base") out.base = argv[++i];
    else if (a.startsWith("@")) out.tags.push(a);
    else if (a === "--tags") {
      while (argv[i + 1]?.startsWith("@")) out.tags.push(argv[++i]);
    }
  }
  return out;
}

function gitChangedFiles(base) {
  try {
    const out = execSync(`git diff --name-only ${base}...HEAD`, {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    if (out) return out.split(/\r?\n/).filter(Boolean);
  } catch {
    // fall through
  }
  try {
    const out = execSync(`git diff --name-only ${base}`, {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    return out ? out.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function tagsForPaths(files) {
  const selected = new Set();
  for (const file of files) {
    for (const rule of PATH_RULES) {
      if (rule.re.test(file)) {
        for (const t of rule.tags) selected.add(t);
      }
    }
  }
  return [...selected];
}

function expandTags(tags) {
  const out = new Set(tags);
  for (const tag of tags) {
    for (const adj of TAG_ADJACENCY[tag] ?? []) out.add(adj);
  }
  return [...out].sort();
}

function tagsToGrep(tags) {
  return tags.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}

function needsWbJest(files, tags) {
  if (tags.length > 0) return true;
  return files.some(
    (f) =>
      /src\/(lib|components|hooks)\/.*whiteboard/i.test(f) ||
      /sync-client|lifecycle-machine|viewport-align/i.test(f) ||
      /src\/__tests__\/.*whiteboard/i.test(f)
  );
}

module.exports = { tagsForPaths, expandTags, PATH_RULES, TAG };

function main() {
  const args = parseArgs(process.argv.slice(2));
  const files = gitChangedFiles(args.base);
  let tags =
    args.tags.length > 0 ? [...new Set(args.tags)] : tagsForPaths(files);
  tags = expandTags(tags);

  const grep = tagsToGrep(tags);
  const runJest = args.jest && needsWbJest(files, tags);
  const runPlaywright = args.playwright && tags.length > 0;

  console.log("wb-test-select");
  console.log(`  base:       ${args.base}`);
  console.log(`  files:      ${files.length ? files.join(", ") : "(none)"}`);
  console.log(`  tags:       ${tags.length ? tags.join(", ") : "(none — no wb gate)"}`);
  if (grep) {
    console.log(`  grep:       ${grep}`);
  }

  const commands = [];
  if (runJest) {
    commands.push("npm run test:wb-jest");
  }
  if (runPlaywright) {
    commands.push(
      "npx playwright test --project=integration-setup",
      `npx playwright test --project=wb-regression --grep "${grep}"`
    );
  }
  if (tags.length === 0 && files.length > 0) {
    console.log("  note:       diff has no wb-tagged paths — jest-only or docs-only change");
  }
  if (commands.length === 0) {
    console.log("  commands:   (none)");
  } else {
    console.log("  commands:");
    for (const c of commands) console.log(`    ${c}`);
  }

  if (!args.run) {
    console.log("\n(dry-run — pass --run to execute)");
    return;
  }

  const root = path.resolve(__dirname, "..");
  if (runJest) {
    const r = spawnSync("npm run test:wb-jest", {
      shell: true,
      stdio: "inherit",
      cwd: root,
    });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }
  if (runPlaywright) {
    for (const cmd of commands.filter((c) => c.includes("playwright"))) {
      const r = spawnSync(cmd, { shell: true, stdio: "inherit", cwd: root });
      if (r.status !== 0) process.exit(r.status ?? 1);
    }
  }
}

if (require.main === module) {
  main();
}
