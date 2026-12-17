/**
 * @jest-environment node
 *
 * Tutor credentials login: 10 attempts per minute per email, counted in
 * AuthThrottle (the same primitive as account-holder login). The 11th
 * attempt is refused even when the password is correct. Unknown emails
 * still consume a slot and do not reveal that the account is missing.
 */

import bcrypt from "bcryptjs";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { authOptions } from "@/auth-options";
import { normalizeEmail } from "@/lib/normalize-email";
import { uniq } from "../helpers/unique-test-token";

const PASSWORD = "purple-kayak-window-marble-91";

type AuthorizeFn = (
  credentials: Record<string, string> | undefined
) => Promise<{ id: string } | null>;

function authorize(): AuthorizeFn {
  const provider = authOptions.providers.find((p) => p.id === "credentials") as
    | { options?: { authorize?: AuthorizeFn } }
    | undefined;
  const fn = provider?.options?.authorize;
  if (!fn) throw new Error("credentials authorize is missing");
  return fn;
}

function tutorLoginKey(email: string): string {
  const digest = createHash("sha256").update(normalizeEmail(email)).digest("hex");
  return `tutor-login:${digest}`;
}

afterAll(async () => {
  await db.$disconnect();
});

describe("tutor login throttle", () => {
  it("refuses the correct password after 10 attempts and stores the count in AuthThrottle", async () => {
    const email = `${uniq("tutor-login")}@example.com`;
    const admin = await db.adminUser.create({
      data: {
        email,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        passwordHash: await bcrypt.hash(PASSWORD, 4),
      },
    });

    const signIn = authorize();
    for (let i = 0; i < 10; i++) {
      const denied = await signIn({ email, password: "wrong-password-attempt" });
      expect(denied).toBeNull();
    }

    const locked = await signIn({ email, password: PASSWORD });
    expect(locked).toBeNull();

    const row = await db.authThrottle.findUnique({
      where: { scopeKey: tutorLoginKey(email) },
    });
    expect(row?.requestCount).toBe(11);
    expect(row?.kind).toBe("tutor-login");

    await db.authThrottle.deleteMany({ where: { scopeKey: tutorLoginKey(email) } });
    await db.adminUser.delete({ where: { id: admin.id } });
  });

  it("counts an unknown email and still returns the same null as a wrong password", async () => {
    const email = `${uniq("tutor-missing")}@example.com`;
    const signIn = authorize();
    const result = await signIn({ email, password: PASSWORD });
    expect(result).toBeNull();
    const row = await db.authThrottle.findUnique({
      where: { scopeKey: tutorLoginKey(email) },
    });
    expect(row?.requestCount).toBe(1);
    await db.authThrottle.deleteMany({ where: { scopeKey: tutorLoginKey(email) } });
  });
});
