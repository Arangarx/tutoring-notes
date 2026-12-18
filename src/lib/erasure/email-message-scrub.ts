/**
 * EmailMessage has no student id. The only link to a learner is the share
 * URL written by sendUpdateEmail (`<base>/s/<token>`). Student delete and
 * erasure both call this before the share link is revoked or the student
 * row is removed, so the token is still readable.
 */

import type { Prisma } from "@prisma/client";

const TOKEN_CHUNK = 40;

export async function deleteEmailMessagesForShareTokens(
  tx: Prisma.TransactionClient,
  tokens: string[]
): Promise<number> {
  const unique = [...new Set(tokens.filter((token) => token.length > 0))];
  let deleted = 0;
  for (let i = 0; i < unique.length; i += TOKEN_CHUNK) {
    const chunk = unique.slice(i, i + TOKEN_CHUNK);
    const result = await tx.emailMessage.deleteMany({
      where: {
        OR: chunk.map((token) => ({ linkUrl: { endsWith: `/s/${token}` } })),
      },
    });
    deleted += result.count;
  }
  return deleted;
}
