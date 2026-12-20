"use server";

import { redirect } from "next/navigation";
import { OrgMutationError, acceptOrgInvite, readOrgInviteForHolder } from "@/lib/org-scope";

export async function acceptOrgInviteAction(formData: FormData): Promise<void> {
  const token = String(formData.get("token") ?? "");
  try {
    const result = await acceptOrgInvite(token);
    if (!result.ok) {
      const view = await readOrgInviteForHolder(token);
      if (view.kind === "expired" || view.kind === "revoked" || view.kind === "already_used") {
        redirect(`/org-invite/${encodeURIComponent(token)}`);
      }
      redirect("/org-invite/unavailable");
    }
    redirect(result.refreshSession ? "/org-invite/accepted?refresh=1" : "/org-invite/accepted");
  } catch (err) {
    if (err instanceof OrgMutationError && err.code === "session_in_progress") {
      const params = new URLSearchParams({ error: "invite_session_in_progress" });
      if (err.detail) params.set("session", err.detail);
      redirect(`/org-invite/${encodeURIComponent(token)}?${params.toString()}`);
    }
    throw err;
  }
}
