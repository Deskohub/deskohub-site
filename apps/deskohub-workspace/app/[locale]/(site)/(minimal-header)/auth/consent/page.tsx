import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { AuthPageShell } from "@/features/account/components/auth-card";
import { CustomerAgentConsent } from "@/features/account/components/customer-agent-consent";
import { readCustomerAgentConsentDecision } from "@/features/account/components/customer-agent-consent.server";
import { CustomerAgentNotice } from "@/features/account/components/customer-agent-notice";
import { readCustomerAgentSession } from "@/features/account/components/customer-agent-session.server";
import {
  type CustomerAgentConsentRequest,
  readCustomerAgentConsentRequest,
} from "@/features/account/customer-agent-routes";
import { getAccountSignInPath } from "@/features/account/routes";
import { type Locale, m } from "@/features/i18n";
import { getLocalizedPagePath } from "@/features/i18n/routing";
import { runWithRequestLocale } from "@/features/i18n/server/request-locale";
import {
  type SearchParamsRecord,
  toURLSearchParams,
} from "@/shared/utils/search-params";
import { resolveCustomerAgentConsentOutcome } from "./customer-agent-consent-outcome";

type PendingCustomerAgentConsentRequest = Extract<
  CustomerAgentConsentRequest,
  { readonly status: "pending" }
>;

// Blocking, so sending a signed-out customer to sign in is an HTTP redirect.
export const instant = false;

export async function generateMetadata(): Promise<Metadata> {
  return runWithRequestLocale((locale) => ({
    title: m.customerAgentConsentMetadataTitle({}, { locale }),
    description: m.customerAgentConsentMetadataDescription({}, { locale }),
    robots: { index: false, follow: false },
  }));
}

const redirectToSignIn = (locale: Locale, query: URLSearchParams): never => {
  const consentPath = getLocalizedPagePath(locale, "/[locale]/auth/consent");
  redirect(
    getAccountSignInPath(locale, `${consentPath}?${query}`, "assistant")
  );
};

/** The signed-in customer's decision on a pending request, or why not. */
const renderConsentDecision = async (
  locale: Locale,
  query: URLSearchParams,
  request: PendingCustomerAgentConsentRequest
) => {
  const decision = await readCustomerAgentConsentDecision({
    clientId: request.clientId,
    administration: request.administration,
  });
  if (decision.status === "signed-out") {
    return redirectToSignIn(locale, query);
  }
  if (decision.status !== "ready") {
    return (
      <AuthPageShell>
        <CustomerAgentNotice locale={locale} notice={decision.status} />
      </AuthPageShell>
    );
  }
  const outcome = resolveCustomerAgentConsentOutcome({
    request,
    client: decision.client,
    administrator: decision.administrator,
  });
  return (
    <AuthPageShell>
      {"notice" in outcome ? (
        <CustomerAgentNotice locale={locale} notice={outcome.notice} />
      ) : (
        <CustomerAgentConsent
          locale={locale}
          client={outcome.client}
          redirect={request.redirect}
          scopes={request.scopes}
          administration={outcome.administration}
        />
      )}
    </AuthPageShell>
  );
};

/**
 * The OAuth server's consent step: the signed-in customer decides whether an
 * AI assistant may act for their account. A signed-out customer signs in and
 * comes back to the same signed request while it is still valid. Only an
 * administrator is asked about the administration scope; for anyone else
 * the page leaves it out of what Allow grants.
 */
export default async function CustomerAgentConsentPage({
  searchParams,
}: {
  readonly searchParams: Promise<SearchParamsRecord>;
}) {
  await connection();
  return runWithRequestLocale(async (locale) => {
    const [session, record] = await Promise.all([
      readCustomerAgentSession("account.agent-consent"),
      searchParams,
    ]);
    const query = toURLSearchParams(record);
    // A request that can't succeed isn't worth signing in for.
    const request = readCustomerAgentConsentRequest(query, Date.now());
    if (request.status !== "pending") {
      return (
        <AuthPageShell>
          <CustomerAgentNotice locale={locale} notice={request.status} />
        </AuthPageShell>
      );
    }
    if (session === "signed-out") {
      return redirectToSignIn(locale, query);
    }
    if (session !== "signed-in") {
      return (
        <AuthPageShell>
          <CustomerAgentNotice locale={locale} notice={session} />
        </AuthPageShell>
      );
    }
    return renderConsentDecision(locale, query, request);
  });
}
