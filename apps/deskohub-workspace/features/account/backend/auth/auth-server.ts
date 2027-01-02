import "server-only";
import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { openAuthDatabasePool } from "@deskohub/workspace-backend/db/auth-database-pool";
import {
  type WorkspaceAuthConfig as BackendAuthConfig,
  type WorkspaceAuthHookServices as BackendAuthHookServices,
  type MagicLinkSendFunction,
  makeWorkspaceAuth as makeAuth,
  readMagicLinkLocale,
} from "@deskohub/workspace-backend/features/account/auth/auth-server";
import { renderMagicLinkEmail } from "@deskohub/workspace-backend/features/account/auth/magic-link-email";
import { nextCookies } from "better-auth/next-js";
import { Effect, type Layer, Match } from "effect";
import { makeAuthDatabase } from "@/db/auth-database-client";
import { WorkspaceDatabase } from "@/db/database.service";
import { drizzleAuthTables } from "@/db/schema/auth";
import { backendEnv, env } from "@/env";
import { CustomerAccountDeletionService } from "@/features/account/backend/customer-account-deletion";
import type { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { mirrorDeviceAnalyticsConsent } from "@/features/legal/backend/analytics-consent-mirror";
import {
  classifyAgentTraffic,
  unclassifiedTraffic,
} from "@/shared/agent-traffic/agent-traffic";
import { BotProtectionService } from "@/shared/backend/bot-protection/bot-protection.service";
import {
  runWorkspaceEffect,
  runWorkspaceEffectOrElse,
} from "@/shared/backend/workspace-effect";
import { CurrentAgentTraffic } from "@/shared/backend/workspace-request-context";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";
import {
  PasskeyReleaseGate,
  SignInCodeReleaseGate,
} from "../account-release-gates";
import {
  lookupMagicLinkDeliveryLocale,
  type MagicLinkLocaleLookup,
} from "../customer-locale-preference";
import {
  magicLinkDeliveryEnvironment,
  makeMagicLinkEmailDelivery,
} from "./send-magic-link-email";

export type {
  MagicLinkSendFunction,
  SignInEmail,
} from "@deskohub/workspace-backend/features/account/auth/auth-server";

export type WorkspaceAuthHookServices =
  | BackendAuthHookServices
  | AnalyticsConsentLedger
  | BotProtectionService
  | PasskeyReleaseGate
  | SignInCodeReleaseGate;

export type WorkspaceAuthConfig = Omit<
  BackendAuthConfig,
  | "services"
  | "runEffect"
  | "runEffectOrElse"
  | "cookiePlugin"
  | "verifySignIn"
  | "passkeysEnabled"
  | "signInCodeEnabled"
  | "mirrorAnalyticsConsent"
  | "deleteAccount"
> & {
  readonly services: Layer.Layer<WorkspaceAuthHookServices>;
  readonly accountDeletion: Layer.Layer<CustomerAccountDeletionService>;
};

const localCookies = nextCookies();
const cookiesWithExplicitDeletion = {
  ...localCookies,
  hooks: {
    ...localCookies.hooks,
    after: localCookies.hooks.after.map(({ matcher, ...hook }) => ({
      ...hook,
      matcher: (context: Parameters<typeof matcher>[0]) =>
        context.path !== "/delete-user" && matcher(context),
    })),
  },
};

export const makeWorkspaceAuth = (config: WorkspaceAuthConfig) =>
  makeAuth({
    ...config,
    runEffect: runWorkspaceEffect,
    runEffectOrElse: runWorkspaceEffectOrElse,
    cookiePlugin: cookiesWithExplicitDeletion,
    verifySignIn: (headers) =>
      Effect.flatMap(BotProtectionService, (botProtection) =>
        botProtection.verifyHuman({
          verificationFailurePolicy: "allow",
          verifiedBots: { allow: customerAgentNames },
          callSite: "account.sign-in",
        })
      ).pipe(
        Effect.provide(config.services),
        Effect.provideService(
          CurrentAgentTraffic,
          headers ? classifyAgentTraffic(headers) : unclassifiedTraffic
        )
      ),
    passkeysEnabled: () =>
      PasskeyReleaseGate.isOpen.pipe(Effect.provide(config.services)),
    signInCodeEnabled: () =>
      SignInCodeReleaseGate.isOpen.pipe(Effect.provide(config.services)),
    mirrorAnalyticsConsent: (input) =>
      mirrorDeviceAnalyticsConsent({ ...input, source: "sign_in_mirror" }).pipe(
        Effect.asVoid,
        Effect.provide(config.services)
      ),
    deleteAccount: (accountId) =>
      Effect.flatMap(CustomerAccountDeletionService, (service) =>
        service.requestDeletion(accountId)
      ).pipe(Effect.provide(config.accountDeletion)),
  });

/**
 * Picks the magic-link email language. A verified existing account uses its
 * saved preference. An account without a preference, a pre-account (first)
 * delivery, and a pending unverified signup use the initiating site locale.
 * An unreadable preference skips delivery so no wrong-language magic link
 * reaches a customer.
 */
type MagicLinkDeliveryDecision =
  | { readonly action: "deliver"; readonly locale: Locale }
  | {
      readonly action: "skip";
      readonly code: "account.magic-link.locale.read-failed";
    };

const decideMagicLinkDelivery = (
  lookup: MagicLinkLocaleLookup,
  fallback: Locale
): MagicLinkDeliveryDecision => {
  if (lookup.kind === "account")
    return { action: "deliver", locale: lookup.locale };
  if (lookup.kind === "read-failed") {
    return { action: "skip", code: "account.magic-link.locale.read-failed" };
  }
  return { action: "deliver", locale: fallback };
};

const makeWorkspaceMagicLinkDelivery = () =>
  makeMagicLinkEmailDelivery(
    renderMagicLinkEmail,
    magicLinkDeliveryEnvironment({
      VERCEL_ENV: env.VERCEL_ENV,
      NODE_ENV: process.env.NODE_ENV,
    })
  );

/** Better Auth's pool, opened once per process when this module loads. */
const authDatabasePool = openAuthDatabasePool(backendEnv.DATABASE_URL);

export const makeWorkspaceAuthDatabase = () =>
  drizzleAdapter(makeAuthDatabase(authDatabasePool), {
    provider: "pg",
    schema: drizzleAuthTables,
    schemaName: "auth",
  });

/**
 * Runs a task after the response is sent; the Next host passes `after` from
 * `next/server`, so this module stays free of Next.
 */
export type RunAfterResponse = (task: () => unknown) => void;

export const makeWorkspaceSendMagicLink =
  (runAfterResponse: RunAfterResponse): MagicLinkSendFunction =>
  (data) =>
    runWorkspaceEffect("account.magic-link.locale", { boundary: "route" })(
      lookupMagicLinkDeliveryLocale(data.email).pipe(
        Effect.provide(WorkspaceDatabase.Default),
        Effect.orElseSucceed(() => ({ kind: "read-failed" }) as const),
        Effect.map((lookup) =>
          decideMagicLinkDelivery(lookup, readMagicLinkLocale(data))
        ),
        Effect.flatMap((decision) =>
          Match.value(decision).pipe(
            Match.discriminatorsExhaustive("action")({
              skip: ({ code }) =>
                Effect.logWarning(
                  "Magic-link delivery skipped for an existing account with an unreadable language preference.",
                  { code }
                ),
              deliver: ({ locale }) =>
                Effect.sync(() =>
                  runAfterResponse(() =>
                    runWorkspaceEffect("account.magic-link.deliver", {
                      boundary: "task",
                    })(
                      makeWorkspaceMagicLinkDelivery().deliver({
                        email: data.email,
                        url: data.url,
                        code: data.code,
                        locale,
                      })
                    )
                  )
                ),
            })
          )
        )
      )
    );
