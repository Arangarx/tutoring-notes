"use client";

import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * The JWT can still say WAITLISTED after the database row is APPROVED.
 * session.update() re-reads the row (trigger === "update"), then we leave
 * this page. Middleware would otherwise send /admin straight back here.
 */
export function RefreshApprovedSession() {
  const { update } = useSession();
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await update();
      if (!cancelled) router.replace("/admin/students");
    })();
    return () => {
      cancelled = true;
    };
  }, [update, router]);

  return (
    <p className="text-sm text-muted-foreground" data-testid="approval-refresh">
      Opening your students…
    </p>
  );
}
