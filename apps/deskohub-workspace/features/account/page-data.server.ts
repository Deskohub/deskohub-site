import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import type { AccountPage } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { cache } from "react";
import {
  accountPageCapabilities,
  liveAccountPageLayers,
} from "@/features/account/account-page-capabilities.server";
import {
  accountStateLoaders,
  type CustomerAccountStateWithHistory,
} from "@/features/account/backend/account-state";
import { ReferralReleaseGateRequest } from "@/features/referrals/referral-release-gate.server";
import { RememberedReferral } from "@/features/referrals/remembered-referral.service";
import { revalidateInvalidatedTagsAfterResponse } from "@/shared/backend/cache-invalidation";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { activeScopedPreviewRequest } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { referralOverviewWithTransport } from "./backend/referrals-transport.server";
import { customerAgentConsentScopes } from "./customer-agent-routes";

// The account page state is the account state with the reservation history
// each state shows. Loading it never fails, and keeps the account state's
// deliberate side effects (auto-link referral recording and the signup
// referral retry).
export type { CustomerAccountStateWithHistory as CustomerAccountPageState } from "@/features/account/backend/account-state";

/**
 * Loads the account page state behind the page's single runtime edge. The
 * account page is the signed-in customer's site locale, so it reads no
 * separate language preference.
 */
const pageLoaders = accountStateLoaders(referralOverviewWithTransport);

// Passkeys and consent are shared with the app contract, whose optional
// fields arrive without keys. Never show an incomplete list of permissions.
// The installed API omits `directUpload` to stay wire-compatible with the app
// contract, so an available avatar marks direct upload here for the verified
// installed API path.
const accountFromApi = (page: AccountPage): CustomerAccountStateWithHistory => {
  if (page.kind === "unavailable" || page.kind === "unauthenticated")
    return page;
  const { assistants, passkeys, ...account } = page;
  const connections = assistants?.map((connection) => ({
    ...connection,
    name: connection.name,
    host: connection.host,
    scopes: customerAgentConsentScopes.filter((scope) =>
      connection.scopes.includes(scope)
    ),
  }));
  const complete = connections?.every(
    (entry, index) => entry.scopes.length === assistants?.[index]?.scopes.length
  );
  const projected =
    account.kind === "linked" && account.avatar.kind === "available"
      ? {
          ...account,
          avatar: { ...account.avatar, directUpload: true as const },
        }
      : account;
  return {
    ...projected,
    ...(assistants !== undefined && {
      assistants: complete && connections ? connections : null,
    }),
    ...(passkeys && {
      passkeys: {
        accountId: passkeys.accountId,
        passkeys:
          passkeys.passkeys?.map((key) => ({
            ...key,
            name: key.name,
            provider: key.provider,
          })) ?? null,
      },
    }),
  };
};

const loadPage = Effect.gen(function* () {
  const scoped = yield* activeScopedPreviewRequest();
  if (scoped === undefined) {
    return yield* pageLoaders.loadAccountStateWithHistory.pipe(
      Effect.provide(accountPageCapabilities(liveAccountPageLayers))
    );
  }
  const caller = RequestCaller.customer(
    yield* currentRequestHeaders,
    baseLocale
  );
  if (caller.cookie === undefined) return { kind: "unauthenticated" } as const;

  const referralCode = yield* RememberedReferral.browserCode.pipe(
    Effect.provide(ReferralReleaseGateRequest)
  );
  return yield* withWorkspaceRpcClient(
    caller,
    scoped.binding,
    (client) =>
      client.accountPage(referralCode === undefined ? {} : { referralCode }),
    "protected-reservation"
  ).pipe(revalidateInvalidatedTagsAfterResponse, Effect.map(accountFromApi));
}).pipe(
  Effect.tapError(() =>
    Effect.logWarning("The customer account page could not be loaded.", {
      code: "account.page.read",
    })
  ),
  Effect.orElseSucceed(() => ({ kind: "unavailable" }) as const)
);

export const loadCustomerAccountPage = cache(
  (): Promise<CustomerAccountStateWithHistory> =>
    runWorkspaceEffect("account.page", { boundary: "page" })(loadPage)
);
