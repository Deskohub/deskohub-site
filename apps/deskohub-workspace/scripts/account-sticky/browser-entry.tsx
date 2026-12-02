import { baseLocale, supportedLocales } from "@deskohub/i18n/locale-registry";
import { type ReactNode, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AccountShell } from "@/features/account/components/shell/account-shell";
import {
  type AccountSection,
  accountSectionLabel,
} from "@/features/account/sections";
import { type Locale, m } from "@/features/i18n";
import { UnstyledButton } from "@/shared/components/ui/unstyled-button";
import { cn } from "@/shared/utils";
import "../../app/globals.css";

type ContentVariant = "short" | "tall";
type SidebarVariant = "normal" | "tall";

const contentLines = {
  short: ["short-1", "short-2", "short-3"],
  tall: [
    "tall-1",
    "tall-2",
    "tall-3",
    "tall-4",
    "tall-5",
    "tall-6",
    "tall-7",
    "tall-8",
    "tall-9",
    "tall-10",
    "tall-11",
    "tall-12",
    "tall-13",
    "tall-14",
    "tall-15",
    "tall-16",
    "tall-17",
    "tall-18",
  ],
} as const satisfies Record<ContentVariant, readonly string[]>;

const readVariant = <T extends string>(
  name: string,
  values: readonly T[],
  fallback: T
): T => {
  const value = new URLSearchParams(window.location.search).get(name);
  return values.find((candidate) => candidate === value) ?? fallback;
};

const readFixtureVariants = () => ({
  content: readVariant("content", ["short", "tall"], "short"),
  locale: readVariant("locale", supportedLocales, baseLocale),
  sidebar: readVariant("sidebar", ["normal", "tall"], "normal"),
});

function SyntheticContent({
  activeSection,
  locale,
  variant,
}: {
  readonly activeSection: AccountSection;
  readonly locale: Locale;
  readonly variant: ContentVariant;
}) {
  let description: string;
  switch (activeSection) {
    case "billing": {
      description = m.accountBillingPaymentMethodsUnavailable({}, { locale });
      break;
    }
    case "danger": {
      description = m.legalScreenArchiveDescription({}, { locale });
      break;
    }
    case "legal": {
      description = m.legalScreenAnalyticsDescription({}, { locale });
      break;
    }
    case "profile": {
      description = m.accountProfileScreenVerifiedEmail({}, { locale });
      break;
    }
    case "reservations": {
      description = m.accountFeatureUnavailableDescription({}, { locale });
      break;
    }
  }

  return (
    <section
      aria-labelledby="account-sticky-content-heading"
      data-account-sticky-content
      className={cn(
        "rounded-account-panel border border-line bg-white/76 p-6",
        variant === "tall" ? "min-h-400" : "min-h-80"
      )}
    >
      <h2 id="account-sticky-content-heading">
        {accountSectionLabel(activeSection, locale)}
      </h2>
      {contentLines[variant].map((line) => (
        <p key={line}>{description}</p>
      ))}
    </section>
  );
}

function SyntheticSidebarFooter({
  locale,
  variant,
}: {
  readonly locale: Locale;
  readonly variant: SidebarVariant;
}) {
  return (
    <div
      data-account-sticky-sidebar-footer
      className={cn(
        "flex flex-col gap-3 rounded-2xl border border-line bg-surface-linen p-4",
        variant === "tall" ? "min-h-205 justify-end" : "min-h-36 justify-start"
      )}
    >
      <h2 className="m-0">{m.accountHelpTitle({}, { locale })}</h2>
      <p className="m-0">
        {m.accountHelpBody(
          { contact: m.accountHelpContact({}, { locale }) },
          { locale }
        )}
      </p>
      <UnstyledButton id="account-sticky-sidebar-help">
        {m.accountHelpContact({}, { locale })}
      </UnstyledButton>
      <UnstyledButton id="account-sticky-sidebar-final">
        {m.accountHelpTitle({}, { locale })}
      </UnstyledButton>
    </div>
  );
}

function SyntheticSiteHeader({ locale }: { readonly locale: Locale }) {
  return (
    <header
      data-account-sticky-site-header
      className="fixed inset-x-0 top-0 z-10 flex h-(--site-header-height) w-full items-center bg-navy-blue px-6 text-white"
    >
      {m.accountTitle({}, { locale })}
    </header>
  );
}

function SyntheticPageFooter({ locale }: { readonly locale: Locale }) {
  return (
    <footer
      id="account-sticky-page-footer"
      data-account-sticky-page-footer
      className="min-h-40 bg-navy-blue px-6 py-8 text-white"
    >
      <h2 id="account-sticky-page-footer-heading">
        {m.footerLegalLabel({}, { locale })}
      </h2>
      <a className="text-white" href="#account-sticky-page-footer">
        {m.footerPrivacyLink({}, { locale })}
      </a>
    </footer>
  );
}

function Fixture() {
  const { content, locale, sidebar } = readFixtureVariants();
  const [activeSection, setActiveSection] = useState<AccountSection>("profile");

  useLayoutEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dataset.accountStickyReady = "true";
  }, [locale]);

  const children: ReactNode = (
    <SyntheticContent
      activeSection={activeSection}
      locale={locale}
      variant={content}
    />
  );

  return (
    <>
      <SyntheticSiteHeader locale={locale} />
      <div
        data-account-sticky-fixture
        data-content-variant={content}
        data-locale={locale}
        data-sidebar-variant={sidebar}
      >
        <AccountShell
          activeSection={activeSection}
          locale={locale}
          onSectionChange={setActiveSection}
          reservationCount={2}
          signOut={
            <UnstyledButton>{m.accountSignOut({}, { locale })}</UnstyledButton>
          }
          sidebarFooter={
            <SyntheticSidebarFooter locale={locale} variant={sidebar} />
          }
        >
          {children}
        </AccountShell>
      </div>
      <SyntheticPageFooter locale={locale} />
    </>
  );
}

const rootElement = document.getElementById("account-sticky-root");
if (!rootElement) throw new Error("Account sticky fixture root is missing");

createRoot(rootElement).render(<Fixture />);
