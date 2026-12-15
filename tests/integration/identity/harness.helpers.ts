import { PrismaClient } from "@prisma/client";

import { readHarnessMailUrl, type HarnessMailKind } from "@/lib/playwright-harness-mail";

const { assertLocalDatabaseUrlForHarness } = require("../../../scripts/wb-regression-local-db.cjs");

/** Snapshots and consent rows block session, student, tutor, and organization deletes. */
export async function deleteOwnedStudents(
  prisma: PrismaClient,
  where: { adminUserId: string } | { organizationId: string }
): Promise<void> {
  const students = await prisma.student.findMany({ where, select: { id: true } });
  const studentIds = students.map((student) => student.id);
  if (studentIds.length === 0) return;
  const sessions = await prisma.whiteboardSession.findMany({
    where: { studentId: { in: studentIds } },
    select: { id: true },
  });
  const sessionIds = sessions.map((session) => session.id);
  if (sessionIds.length > 0) {
    await prisma.sessionConsentSnapshot.deleteMany({
      where: { whiteboardSessionId: { in: sessionIds } },
    });
  }
  if ("adminUserId" in where) {
    await prisma.consentRecord.deleteMany({ where: { adminUserId: where.adminUserId } });
  } else {
    await prisma.consentRecord.deleteMany({ where: { organizationId: where.organizationId } });
  }
  await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
}

export async function withPrisma<T>(run: (prisma: PrismaClient) => Promise<T>): Promise<T> {
  assertLocalDatabaseUrlForHarness();
  const prisma = new PrismaClient();
  try {
    return await run(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

/** Poll the harness mailbox until a link for this address is written. */
export async function waitForHarnessMail(kind: HarnessMailKind, email: string): Promise<URL> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const raw = readHarnessMailUrl(kind, email);
    if (raw) return new URL(raw);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`No ${kind} link was written for ${email}.`);
}
