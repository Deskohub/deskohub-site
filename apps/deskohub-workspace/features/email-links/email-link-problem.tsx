"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import {
  getAccountSectionPath,
  getAccountSignInPath,
} from "@/features/account/routes";
import { type Locale, m } from "@/features/i18n";
import { getLocalizedPagePath } from "@/features/i18n/page-path";
import { Button } from "@/shared/components/ui/button";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { type EmailLinkKind, isEmailLinkKind } from "./email-link-kind";

type EmailLinkProblemCopy = {
  readonly lead: typeof m.emailLinkProblemBooking;
  /** Where the person finds the same thing without the link. */
  readonly elsewhere?: {
    readonly label: typeof m.emailLinkMyReservations;
    readonly path: (locale: Locale) => string;
  };
};

const copyByKind = {
  booking: {
    lead: m.emailLinkProblemBooking,
    elsewhere: {
      label: m.emailLinkMyReservations,
      path: (locale) => getAccountSectionPath(locale, "reservations"),
    },
  },
  // An invited person may have no account, so only the booker can help.
  invitation: { lead: m.emailLinkProblemInvitation },
  invoice: {
    lead: m.emailLinkProblemInvoice,
    elsewhere: {
      label: m.emailLinkMyInvoices,
      path: (locale) => getAccountSectionPath(locale, "billing"),
    },
  },
  pass: {
    lead: m.emailLinkProblemPass,
    elsewhere: {
      label: m.emailLinkMyPasses,
      path: (locale) => getAccountSectionPath(locale, "passes"),
    },
  },
  "email-settings": {
    lead: m.emailLinkProblemEmailSettings,
    elsewhere: {
      label: m.emailLinkEmailSettings,
      path: (locale) => getAccountSectionPath(locale, "legal"),
    },
  },
  "sign-in": {
    lead: m.emailLinkProblemSignIn,
    elsewhere: {
      label: m.accountCallbackFailedAction,
      path: (locale) => getAccountSignInPath(locale),
    },
  },
} satisfies Record<EmailLinkKind, EmailLinkProblemCopy>;

/** An address that names no kind of link, which no email sends. */
const unknownKindCopy: EmailLinkProblemCopy = { lead: m.notFoundDescription };

/**
 * What a person reads when a link from our email doesn't work. It says the
 * same whether or not the link's booking or person exists.
 */
export function EmailLinkProblem() {
  const locale = useRouteLocale();
  const { kind } = useParams<{ kind: string }>();
  const { lead, elsewhere }: EmailLinkProblemCopy = isEmailLinkKind(kind)
    ? copyByKind[kind]
    : unknownKindCopy;

  return (
    <main
      className="grid min-h-dvh grid-cols-1 place-items-center bg-page-warm px-4 pb-20 pt-[calc(var(--site-header-height)+2.5rem)] text-navy-blue"
      data-email-link-problem=""
    >
      <div className="min-w-0 max-w-xl hyphens-auto text-center wrap-break-word">
        <h1 className="text-balance text-[min(2.25rem,13vw)] leading-tight sm:text-5xl">
          {m.accountCallbackFailedTitle({}, { locale })}
        </h1>
        <p className="mt-5 text-lg leading-8 text-navy-blue/70">
          {lead({}, { locale })}
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          {elsewhere && (
            <Button asChild size="lg" wrap>
              <Link href={elsewhere.path(locale)} prefetch={false}>
                {elsewhere.label({}, { locale })}
              </Link>
            </Button>
          )}
          <Button
            asChild
            size="lg"
            variant={elsewhere ? "secondary" : undefined}
            wrap
          >
            <Link href={getLocalizedPagePath(locale, "/[locale]/contact")}>
              {m.landingFooterContactCta({}, { locale })}
            </Link>
          </Button>
        </div>
      </div>
    </main>
  );
}
