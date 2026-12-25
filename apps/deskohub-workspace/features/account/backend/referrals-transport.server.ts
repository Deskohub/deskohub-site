import "server-only";

import { baseLocale } from "@deskohub/i18n/locale-registry";
import {
  CallerDeletionPending,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import {
  customerAccountUnavailable,
  type LinkedCustomerAccount,
} from "@/features/account/customer-account";
import type { Locale } from "@/features/i18n";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import { ReferralSignupIntentRepository } from "@/features/referrals/signup-intent.repository";
import {
  revalidateInvalidatedTagsAfterResponse,
  updateInvalidatedTags,
} from "@/shared/backend/cache-invalidation";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { referralsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { requireAccountFeature } from "./account-feature-withheld";
import { accountFailure } from "./account-transport.server";
import { CurrentCustomerAccount } from "./current-customer-account";
import {
  accountReferralOverview,
  formatReferralOverview,
} from "./current-referral-overview";
import { acknowledgeCurrentSignupReferral } from "./signup-referral";

const referralCaller = (locale: Locale) =>
  Effect.map(currentRequestHeaders, (headers) =>
    RequestCaller.customer(headers, locale)
  );

export const referralOverviewWithTransport = Effect.fnUntraced(function* (
  account: LinkedCustomerAccount
) {
  const { transport, preview } = yield* referralsBackend;
  if (transport === "local") return yield* accountReferralOverview(account);

  const caller = yield* referralCaller(baseLocale);
  const released = yield* ReferralReleaseGate.isOpen;
  const summary = yield* withWorkspaceRpcClient(
    caller,
    preview,
    (client) => client.referralAccountSummary({ released, ...account }),
    "protected-reservation"
  ).pipe(Effect.flatMap(revalidateInvalidatedTagsAfterResponse));
  return yield* formatReferralOverview(summary);
});

const noticeUnavailable = () =>
  Effect.fail(customerAccountUnavailable("referral.signup-acknowledge"));

const callerRefused = (error: { readonly _tag: string }) =>
  Effect.fail(accountFailure(error));

export const acknowledgeReferralNoticeWithTransport = Effect.fnUntraced(
  function* (locale: Locale) {
    yield* requireAccountFeature("referrals", ReferralReleaseGate.isOpen);
    const { transport, preview } = yield* referralsBackend;
    if (transport === "local") {
      return yield* acknowledgeCurrentSignupReferral().pipe(
        Effect.provide(
          Layer.merge(
            CurrentCustomerAccount.Live,
            ReferralSignupIntentRepository.Live
          )
        )
      );
    }

    const caller = yield* referralCaller(locale);
    return yield* withWorkspaceRpcClient(
      caller,
      preview,
      (client) => client.acknowledgeSignupReferralNotice({ released: true }),
      "protected-reservation"
    ).pipe(Effect.flatMap(updateInvalidatedTags));
  },
  Effect.catchTags({
    BackendUnavailable: noticeUnavailable,
    PreviewBackendUnavailable: noticeUnavailable,
    ReferralsUnavailable: noticeUnavailable,
    CallerAuthenticationUnavailable: callerRefused,
    CallerUnauthenticated: callerRefused,
    CallerForbidden: callerRefused,
    CallerDeletionPending: callerRefused,
    CallerEmailUnverified: callerRefused,
    ReferralNoticeAccessRefused: ({ reason }) => {
      switch (reason) {
        case "unauthenticated":
          return callerRefused(new CallerUnauthenticated());
        case "deletion-pending":
          return callerRefused(new CallerDeletionPending());
        case "profile-error":
          return noticeUnavailable();
      }
    },
    RequestHeadersError: noticeUnavailable,
    ConfigError: noticeUnavailable,
  })
);
