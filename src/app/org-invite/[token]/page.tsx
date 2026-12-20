import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";

import { OrgInviteCard } from "@/components/org/OrgInviteCard";
import { authOptions } from "@/auth-options";
import { normalizeEmail } from "@/lib/normalize-email";
import { orgStaffErrorSentence } from "@/lib/org-staff-messages";
import { readOrgInviteForHolder } from "@/lib/org-scope";

export const dynamic = "force-dynamic";

export default async function OrgInvitePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ error?: string | string[]; session?: string | string[] }>;
}) {
  const { token } = await params;
  const query = await searchParams;
  const view = await readOrgInviteForHolder(token);
  if (view.kind === "unavailable") redirect("/org-invite/unavailable");

  const session = await getServerSession(authOptions);
  const sessionEmail = session?.user?.email ? normalizeEmail(session.user.email) : null;
  const rawError = Array.isArray(query.error) ? query.error[0] : query.error;
  const rawSession = Array.isArray(query.session) ? query.session[0] : query.session;
  const acceptError =
    rawError === "invite_session_in_progress"
      ? orgStaffErrorSentence(rawError, rawSession)
      : null;

  return (
    <OrgInviteCard
      token={token}
      view={view}
      sessionEmail={sessionEmail}
      acceptError={acceptError}
    />
  );
}
