/**
 * Account-holder verify links mint a session once.
 * A second open of the same link does not sign anyone in.
 */
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

import { EMAIL_TOKEN_TTL_MS_24H, generateRawToken, hashToken } from "@/lib/crypto/session-tokens";

const EMPTY_STATE = { cookies: [] as [], origins: [] as [] };
const { assertLocalDatabaseUrlForHarness } = require("../../../scripts/wb-regression-local-db.cjs");

test.describe("account-holder verify link is one-time", () => {
  test.use({ storageState: EMPTY_STATE });

  test("the second open does not mint a session or set mynk_ah_session", async ({ page }) => {
    assertLocalDatabaseUrlForHarness();
    const prisma = new PrismaClient();
    const email = `pw-ah-once-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;
    const raw = generateRawToken();
    let holderId = "";

    try {
      const holder = await prisma.accountHolder.create({
        data: { email, displayName: "PW AH Once", emailVerifiedAt: null },
        select: { id: true },
      });
      holderId = holder.id;
      await prisma.accountHolderEmailToken.create({
        data: {
          accountHolderId: holder.id,
          tokenHash: hashToken(raw),
          purpose: "SIGNUP_VERIFY",
          expiresAt: new Date(Date.now() + EMAIL_TOKEN_TTL_MS_24H),
        },
      });

      const verifyUrl = `/verify-email?token=${encodeURIComponent(raw)}&type=ah`;
      await page.goto(verifyUrl, { waitUntil: "domcontentloaded" });
      expect(await prisma.accountHolderSession.count({ where: { accountHolderId: holder.id } })).toBe(1);

      const browser = page.context().browser();
      if (!browser) throw new Error("browser is required");
      const second = await browser.newContext();
      try {
        const page2 = await second.newPage();
        await page2.goto(verifyUrl, { waitUntil: "domcontentloaded" });
        expect(page2.url()).toContain("/account/login");
        expect(page2.url()).toContain("notice=verified");
        const cookies = await second.cookies();
        expect(cookies.some((cookie) => cookie.name === "mynk_ah_session")).toBe(false);
        expect(await prisma.accountHolderSession.count({ where: { accountHolderId: holder.id } })).toBe(1);
      } finally {
        await second.close();
      }
    } finally {
      if (holderId) {
        await prisma.accountHolderSession.deleteMany({ where: { accountHolderId: holderId } });
        await prisma.accountHolderEmailToken.deleteMany({ where: { accountHolderId: holderId } });
        await prisma.accountHolder.delete({ where: { id: holderId } }).catch(() => undefined);
      }
      await prisma.$disconnect();
    }
  });
});
