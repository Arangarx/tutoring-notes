/**
 * EmailMessage has no student id. The only link to a learner is the share
 * URL written by sendUpdateEmail (`<base>/s/<token>`). Student delete and
 * erasure both call this before the share link is revoked or the student
 * row is removed, so the token is still readable.
 *
 * The match is a bound LIKE with `_` and `%` escaped, so a token that
 * contains an underscore does not delete a different token.
 */

import { Prisma } from "@prisma/client";
import { shareLinkLikePattern } from "@/lib/erasure/share-link-url";

const TOKEN_CHUNK = 40;

export async function deleteEmailMessagesForShareTokens(
  tx: Prisma.TransactionClient,
  tokens: string[]
): Promise<number> {
  const unique = [...new Set(tokens.filter((token) => token.length > 0))];
  let deleted = 0;
  for (let i = 0; i < unique.length; i += TOKEN_CHUNK) {
    const chunk = unique.slice(i, i + TOKEN_CHUNK);
    const clauses = chunk.map(
      (token) => Prisma.sql`"linkUrl" LIKE ${shareLinkLikePattern(token)} ESCAPE '\\'`
    );
    const count = await tx.$executeRaw`
      DELETE FROM "EmailMessage"
      WHERE ${Prisma.join(clauses, " OR ")}
    `;
    deleted += count;
  }
  return deleted;
}
