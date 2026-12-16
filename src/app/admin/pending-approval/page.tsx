import { getServerSession } from "next-auth";
import { authOptions } from "@/auth-options";
import { redirect } from "next/navigation";
import { getAdminByEmail } from "@/lib/auth-db";
import { isEnvAdminId } from "@/lib/env-admin-id";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PendingApprovalSignOut } from "./PendingApprovalSignOut";

export const dynamic = "force-dynamic";

export default async function PendingApprovalPage() {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    redirect("/login");
  }
  if (isEnvAdminId(session.user.id)) {
    redirect("/admin");
  }

  // The JWT can stay APPROVED for minutes after the row is waitlisted.
  // Trust the row, or this page sends the tutor back to /admin and the
  // scope gate sends them here again.
  const live = session.user.email ? await getAdminByEmail(session.user.email) : null;
  const approvalStatus = live?.approvalStatus ?? session.user.approvalStatus;
  if (!approvalStatus || approvalStatus === "APPROVED") {
    redirect("/admin");
  }

  const email = session.user.email ?? "your account";
  const isRejected = approvalStatus === "REJECTED";

  return (
    <div className="flex flex-col items-center justify-center py-12">
      <Card className="w-full max-w-md">
          <CardHeader className="space-y-1">
            <CardTitle className="text-xl">
              {isRejected ? "Account not approved" : "Account pending approval"}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Your tutor account (<span className="font-medium text-foreground">{email}</span>)
              {isRejected
                ? " was not approved for platform access."
                : " has been created and is pending operator approval."}
            </p>
            <p className="text-sm text-muted-foreground">
              {isRejected
                ? "If you believe this is an error, please contact your administrator."
                : "Once approved you will have full access to the platform. If you are expecting faster access, please contact your administrator."}
            </p>
            <div className="pt-2">
              <PendingApprovalSignOut />
            </div>
          </CardContent>
      </Card>
    </div>
  );
}
