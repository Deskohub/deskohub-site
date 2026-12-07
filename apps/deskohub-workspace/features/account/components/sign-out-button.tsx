"use client";

import { LogOut } from "lucide-react";
import { useState } from "react";
import { signOutOfAccount } from "@/features/account/account-exit";
import { type Locale, m } from "@/features/i18n";
import { leaveDocument } from "@/shared/browser/document-navigation";
import { Button } from "@/shared/components/ui/button";
import {
  useAllowNextUnload,
  useConfirmDiscardChanges,
} from "@/shared/components/unsaved-changes-guard";

type SignOutButtonProps = {
  readonly loading?: boolean;
  readonly locale: Locale;
};

export function SignOutButton({ loading, locale }: SignOutButtonProps) {
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const confirmDiscardChanges = useConfirmDiscardChanges();
  const allowNextUnload = useAllowNextUnload();

  const signOut = async () => {
    const target = `/${locale}`;
    if (!confirmDiscardChanges()) return;

    setSigningOut(true);
    setSignOutFailed(false);

    if ((await signOutOfAccount()) === "failed") {
      setSigningOut(false);
      setSignOutFailed(true);
      return;
    }
    allowNextUnload();
    leaveDocument(target);
  };

  return (
    <div className="flex flex-col items-end gap-2">
      <Button
        loading={loading}
        id="account-sign-out"
        type="button"
        disabled={signingOut}
        tone="danger"
        wrap
        onClick={signOut}
      >
        <LogOut aria-hidden className="size-4" />
        {m.accountSignOut({}, { locale })}
      </Button>
      {signOutFailed && (
        <div role="alert" className="text-sm text-account-danger">
          {m.accountSignOutFailed({}, { locale })}
        </div>
      )}
    </div>
  );
}
