import { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  type AccountSection,
  accountSectionLabel,
} from "@/features/account/sections";
import { m } from "@/features/i18n";
import { Input } from "@/shared/components/ui/input";
import { UnstyledButton } from "@/shared/components/ui/unstyled-button";
import { AccountSectionPanel } from "./account-section-panel";
import { AccountShell } from "./account-shell";

const locale = "en-US" as const;
const sections = [
  "reservations",
  "referrals",
  "profile",
  "assistants",
  "billing",
  "legal",
  "danger",
] as const satisfies readonly AccountSection[];
function AccountShellHarness() {
  const [activeSection, setActiveSection] =
    useState<AccountSection>("reservations");

  return (
    <AccountShell
      activeSection={activeSection}
      locale={locale}
      onSectionChange={setActiveSection}
      reservationCount={3}
      sidebarFooter={<p>Synthetic help card</p>}
      signOut={
        <UnstyledButton>{m.accountSignOut({}, { locale })}</UnstyledButton>
      }
    >
      {sections.map((section) => (
        <div
          data-account-panel={section}
          hidden={activeSection !== section}
          key={section}
        >
          <AccountSectionPanel
            title={accountSectionLabel(section, locale)}
            variant={section === "danger" ? "destructive" : "default"}
          >
            <label
              className="grid gap-2"
              htmlFor={`${section}-synthetic-field`}
            >
              Synthetic field
              <Input id={`${section}-synthetic-field`} />
            </label>
            <div className="h-600" data-synthetic-long-content="" />
          </AccountSectionPanel>
        </div>
      ))}
    </AccountShell>
  );
}

const mountPoint = document.getElementById("account-shell-test-root");

if (!mountPoint) {
  throw new Error("The AccountShell browser harness root is missing.");
}

createRoot(mountPoint).render(<AccountShellHarness />);
