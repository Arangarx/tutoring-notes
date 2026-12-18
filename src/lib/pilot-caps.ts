/**
 * Pilot spend and mail caps. One parser so auth throttles and the AI budget
 * do not each invent a number reader.
 *
 * Windows are rolling: AI, TURN, and update-email use 24 hours; outbound mail
 * uses 1 hour. Tutor login stays 10 attempts per 60 seconds.
 */

export const PILOT_AI_LIMIT_MESSAGE =
  "You've reached today's usage limit for the pilot. You can start a new session tomorrow.";

export const UPDATE_EMAIL_CAP_MESSAGE =
  "You've reached today's limit for update emails. Try again tomorrow.";

export const PARENT_EMAIL_SAVE_CAP_MESSAGE =
  "You've reached today's limit for saving a parent email. Try again tomorrow.";

export const UPDATE_EMAIL_UNKNOWN_RECIPIENT =
  "That email isn't a saved contact for this student. Save the parent email first, then send the update.";

export const TUTOR_LOGIN_MAX = 10;
export const TUTOR_LOGIN_WINDOW_MS = 60_000;
export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export function readCapNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return value;
}

export function tutorDailyAiUsdCap(): number {
  return readCapNumber("TUTOR_DAILY_AI_USD_CAP", 10);
}

export function tutorDailyTurnMintCap(): number {
  return readCapNumber("TUTOR_DAILY_TURN_MINT_CAP", 50);
}

export function tutorDailyUpdateEmailCap(): number {
  return readCapNumber("TUTOR_DAILY_UPDATE_EMAIL_CAP", 20);
}

export function tutorDailyParentEmailSaveCap(): number {
  return readCapNumber("TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP", 5);
}

export function outboundMailHourlyCap(): number {
  return readCapNumber("OUTBOUND_MAIL_HOURLY_CAP", 5);
}

/** One hourly ceiling for every signup, verify, forgot-password, and operator-notify send. */
export function outboundMailGlobalHourlyCap(): number {
  return readCapNumber("OUTBOUND_MAIL_GLOBAL_HOURLY_CAP", 30);
}
