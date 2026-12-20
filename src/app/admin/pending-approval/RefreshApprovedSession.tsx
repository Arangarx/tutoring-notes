"use client";

import { useSession } from "next-auth/react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/**
 * The JWT can still say WAITLISTED after the database row is APPROVED.
 * session.update() re-reads the row (trigger === "update"), then we leave
 * this page. Middleware would otherwise send /admin straight back here.
 */
export function RefreshApprovedSession() {
  const { update } = useSession();
  const router = useRouter();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await update();
        if (!cancelled) router.replace("/admin/students");
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [update, router]);

  if (failed) {
    return (
      <p className="text-sm text-destructive" role="alert">
        Could not refresh your session.{" "}
        <a href="/admin/pending-approval" className="underline">
          Try again
        </a>
      </p>
    );
  }

  return (
    <p className="text-sm text-muted-foreground" data-testid="approval-refresh">
      Opening your students…
    </p>
  );
}
