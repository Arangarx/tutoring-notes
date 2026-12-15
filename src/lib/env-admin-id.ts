/**
 * Subject of the legacy env-only Credentials login. There is no AdminUser row.
 * This file has no imports so Edge middleware can use it without loading env parsing.
 */
export const ENV_ADMIN_ID = "admin";

export function isEnvAdminId(id: string | null | undefined): boolean {
  return id === ENV_ADMIN_ID;
}
