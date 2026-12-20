/**
 * Spec defaults with the env vars deleted. Literals are the Andrew pilot
 * numbers, not values imported from the implementation.
 */

import {
  outboundMailGlobalHourlyCap,
  outboundMailHourlyCap,
  outboundMailIpHourlyCap,
  outboundMailOperatorHourlyCap,
  tutorDailyAiBackstopUsdCap,
  tutorDailyAiUsdCap,
  tutorDailyParentEmailSaveCap,
  tutorDailyTurnMintCap,
  tutorDailyUpdateEmailCap,
  TUTOR_LOGIN_MAX,
  NOTES_LATE_RETRY_WINDOW_MS,
} from "@/lib/pilot-caps";

const KEYS = [
  "TUTOR_DAILY_AI_USD_CAP",
  "TUTOR_DAILY_TURN_MINT_CAP",
  "TUTOR_DAILY_UPDATE_EMAIL_CAP",
  "TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP",
  "OUTBOUND_MAIL_GLOBAL_HOURLY_CAP",
  "OUTBOUND_MAIL_OPERATOR_HOURLY_CAP",
  "OUTBOUND_MAIL_HOURLY_CAP",
  "OUTBOUND_MAIL_IP_HOURLY_CAP",
] as const;

const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterAll(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("pilot cap defaults with env deleted", () => {
  it("uses $10 AI, 50 TURN mints, 20 update emails, 5 parent-email saves", () => {
    expect(tutorDailyAiUsdCap()).toBe(10);
    expect(tutorDailyTurnMintCap()).toBe(50);
    expect(tutorDailyUpdateEmailCap()).toBe(20);
    expect(tutorDailyParentEmailSaveCap()).toBe(5);
  });

  it("uses 30/h user-mail global, 100/h operator mail, and 10/min login", () => {
    expect(outboundMailGlobalHourlyCap()).toBe(30);
    expect(outboundMailOperatorHourlyCap()).toBe(100);
    expect(TUTOR_LOGIN_MAX).toBe(10);
    expect(outboundMailHourlyCap()).toBe(5);
  });

  it("uses 10/h per client IP and a $50 AI backstop", () => {
    expect(outboundMailIpHourlyCap()).toBe(10);
    expect(tutorDailyAiBackstopUsdCap()).toBe(50);
  });

  it("uses a 15-minute late-retry window for automatic notes paths", () => {
    expect(NOTES_LATE_RETRY_WINDOW_MS).toBe(15 * 60 * 1000);
  });
});
