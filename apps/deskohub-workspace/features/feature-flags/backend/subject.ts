import { getCurrentFeatureFlagAudience as requestAudience } from "@deskohub/workspace-backend/features/feature-flags/backend/subject";
import { hasDeviceAnalyticsConsent } from "@deskohub/workspace-backend/shared/backend/analytics/visitor-identity";
import type { FeatureFlagAccount } from "@deskohub/workspace-backend/shared/backend/workspace-request-context";
import { cached } from "@deskohub/workspace-backend/shared/cached";
import { allowlistCallerCookies } from "@deskohub/workspace-rpc";
import { Effect } from "effect";

// Repeated gates in the same request share the session and ledger read. An
// anonymous visitor needs neither. No customer identity enters the page cache.
const accounts = new WeakMap<Headers, FeatureFlagAccount>();

const websiteAccount = (headers: Headers): FeatureFlagAccount | undefined => {
  const cookies = headers.get("cookie");
  if (!allowlistCallerCookies(cookies, "customer")) return undefined;
  if (!hasDeviceAnalyticsConsent(cookies ?? ""))
    return Effect.succeed(undefined);
  return Effect.suspend(() => {
    const existing = accounts.get(headers);
    if (existing) return existing;
    const read = Effect.promise(
      () => import("./website-flag-account.server")
    ).pipe(Effect.flatMap(({ websiteFlagAccount }) => websiteFlagAccount));
    return cached(read).pipe(
      Effect.flatMap((account) => {
        accounts.set(headers, account);
        return account;
      })
    );
  });
};

export const getCurrentFeatureFlagAudience = () =>
  requestAudience(websiteAccount);
