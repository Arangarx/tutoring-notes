import { env } from "@/lib/env";
import { ENV_ADMIN_ID, isEnvAdminId } from "@/lib/env-admin-id";

export { ENV_ADMIN_ID, isEnvAdminId };

/**
 * Legacy Credentials login. The address matches ADMIN_EMAIL (trimmed,
 * case-insensitive) and ADMIN_PASSWORD is configured. The password itself
 * is compared exactly by the caller.
 */
export function isEnvAdminEmail(email: string | null | undefined): boolean {
  if (!email || !env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) return false;
  return email.trim().toLowerCase() === env.ADMIN_EMAIL.trim().toLowerCase();
}

/**
 * Owner id for an OAuth connection write.
 * - Env admin (id ENV_ADMIN_ID and the env email) with no AdminUser row for
 *   that email → null.
 * - Env admin when a row shares that email → undefined. getStudentScope
 *   resolves the row first, so a null-owner write would be orphaned. Fail
 *   closed: the callback writes nothing and redirects to /login.
 * - A session whose id is the resolved AdminUser → that id.
 * - Anything else, including an email that matches a row but an id that does
 *   not → undefined (write nothing).
 */
export function resolveOAuthAdminUserId(
  user: { id?: string | null; email?: string | null } | null | undefined,
  adminUser: { id: string } | null | undefined,
): string | null | undefined {
  if (isEnvAdminId(user?.id) && isEnvAdminEmail(user?.email)) {
    if (adminUser) return undefined;
    return null;
  }
  if (adminUser?.id && user?.id && user.id === adminUser.id) return adminUser.id;
  return undefined;
}
