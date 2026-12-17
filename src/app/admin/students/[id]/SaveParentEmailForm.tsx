"use client";

import { useActionState } from "react";
import { FormSubmitButton } from "@/components/ui/form-submit-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { saveParentEmailAction, type SaveParentEmailResult } from "./actions";

export function SaveParentEmailForm({
  studentId,
  defaultEmail,
}: {
  studentId: string;
  defaultEmail: string | null;
}) {
  const [state, formAction] = useActionState(
    saveParentEmailAction,
    null as SaveParentEmailResult | null
  );

  return (
    <form action={formAction} className="space-y-4" data-testid="save-parent-email">
      <input type="hidden" name="studentId" value={studentId} />
      <div className="space-y-2">
        <Label htmlFor="parentEmail">Parent email</Label>
        <Input
          id="parentEmail"
          name="email"
          type="email"
          required
          defaultValue={defaultEmail ?? ""}
          data-testid="save-parent-email-input"
          className="min-h-11"
          autoComplete="email"
        />
      </div>
      <div className="flex justify-end">
        <FormSubmitButton
          label="Save parent email"
          pendingLabel="Saving…"
          data-testid="save-parent-email-submit"
        />
      </div>
      {state?.ok === true ? (
        <p className="text-sm text-success" role="status">
          Saved parent email.
        </p>
      ) : null}
      {state && state.ok === false ? (
        <p className="mt-4 text-sm text-destructive" role="alert">
          {state.error}
        </p>
      ) : null}
    </form>
  );
}
