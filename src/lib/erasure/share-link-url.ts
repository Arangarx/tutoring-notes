/**
 * The share URL `sendUpdateEmail` writes onto EmailMessage.linkUrl, and the
 * matcher erasure / student delete use to find those rows. One builder so a
 * token that contains `_` or `%` is escaped the same way it was sent.
 */

/** Suffix stored on the message: `/s/<token>`. */
export function shareLinkPath(token: string): string {
  return `/s/${token}`;
}

/** Absolute link, no trailing slash on the base. */
export function shareLinkUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}${shareLinkPath(token)}`;
}

/**
 * LIKE wildcard escape. `_` matches one character and `%` matches any run.
 * The backslash is the ESCAPE character passed to PostgreSQL.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Bound pattern: any prefix, then the exact `/s/<token>` suffix. */
export function shareLinkLikePattern(token: string): string {
  return `%${escapeLikePattern(shareLinkPath(token))}`;
}
