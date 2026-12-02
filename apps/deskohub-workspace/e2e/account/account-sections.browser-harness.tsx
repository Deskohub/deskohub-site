import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AccountShell } from "@/features/account/components/shell/account-shell";
import type { AccountSection } from "@/features/account/sections";
import { m } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";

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

/** Each panel renders the landmark `accountSectionLandmarks` names. */
const SectionPanel = ({ section }: { readonly section: AccountSection }) => {
  switch (section) {
    case "reservations":
      return <h2 id="account-reservations-past-title">Past reservations</h2>;
    case "referrals":
      return <section data-screen="referrals-screen" />;
    case "profile":
      return (
        <section data-screen="profile-screen">
          <Input id="account-profile-first-name" />
        </section>
      );
    case "assistants":
      return <h2 id="account-assistants-title">Connected assistants</h2>;
    case "billing":
      return <select id="account-profile-billing-kind" />;
    case "legal":
      // The real section links to the privacy policy more than once.
      return (
        <section aria-labelledby="account-legal-title">
          <h2 id="account-legal-title">Legal</h2>
          <a href={`/${locale}/privacy-policy`}>Privacy policy</a>
          <a href={`/${locale}/privacy-policy`}>privacy policy</a>
        </section>
      );
    case "danger":
      return (
        <Button id="delete-account-trigger" type="button">
          Delete account
        </Button>
      );
    default:
      return null;
  }
};

function AccountSectionsHarness() {
  const [activeSection, setActiveSection] =
    useState<AccountSection>("reservations");

  return (
    <main>
      <AccountShell
        activeSection={activeSection}
        locale={locale}
        onSectionChange={setActiveSection}
        reservationCount={3}
        signOut={
          <Button type="button">{m.accountSignOut({}, { locale })}</Button>
        }
      >
        {sections.map((section) => (
          <div hidden={activeSection !== section} key={section}>
            <SectionPanel section={section} />
          </div>
        ))}
      </AccountShell>
    </main>
  );
}

const mountPoint = document.getElementById("account-sections-test-root");

if (!mountPoint) {
  throw new Error("The account sections browser harness root is missing.");
}

createRoot(mountPoint).render(<AccountSectionsHarness />);
