import {
  DotyposBranchIdSchema,
  DotyposClientIdSchema,
  DotyposCloudIdSchema,
  DotyposEmployeeIdSchema,
} from "@deskohub/dotypos";
import { createEnv } from "@t3-oss/env-core";
import { Effect, Schema } from "effect";
import { urlStringSchema } from "../shared/utils/url-schema";
import {
  parseWorkspaceE2EFlowsInput,
  resolveWorkspaceE2EFlowSelection,
  type WorkspaceE2EFlowSelection,
} from "./flows";

const toEnvironmentSchema = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.toStandardSchemaV1(schema);

const optionalNonEmptyString = toEnvironmentSchema(
  Schema.optional(Schema.NonEmptyString)
);
const optionalPositiveInteger = toEnvironmentSchema(
  Schema.optional(
    Schema.FiniteFromString.check(Schema.isInt()).check(Schema.isGreaterThan(0))
  )
);
const optionalAllocationShard = toEnvironmentSchema(
  Schema.optional(
    Schema.FiniteFromString.check(Schema.isInt())
      .check(Schema.isGreaterThan(0))
      .check(Schema.isLessThanOrEqualTo(3))
  )
);
const optionalDirectPostgresUrl = toEnvironmentSchema(
  Schema.optional(
    Schema.String.check(
      Schema.makeFilter(
        (value) => {
          if (!URL.canParse(value)) return false;
          const url = new URL(value);
          return (
            (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
            !url.hostname.split(".")[0]?.endsWith("-pooler")
          );
        },
        { expected: "a direct PostgreSQL URL" }
      )
    )
  )
);
const nonEmptyString = toEnvironmentSchema(Schema.NonEmptyString);
const optionalUrl = toEnvironmentSchema(Schema.optional(urlStringSchema));
const url = toEnvironmentSchema(urlStringSchema);
const optionalOptIn = toEnvironmentSchema(
  Schema.optional(Schema.Literals(["true"]))
);
const optionalFlowsInput = toEnvironmentSchema(
  Schema.optional(
    Schema.String.check(
      Schema.makeFilter((value) => parseWorkspaceE2EFlowsInput(value).ok, {
        expected: "valid Workspace E2E flow selection",
      })
    )
  )
);
type RuntimeEnvironment = Readonly<Record<string, string | undefined>>;

export const e2ePaymentProviderModeSchema = Schema.Literals([
  "nexi",
  "mock",
  "fallback",
]);
type E2EPaymentProviderMode = typeof e2ePaymentProviderModeSchema.Type;
export type E2EPaymentProvider = Exclude<E2EPaymentProviderMode, "fallback">;

export const initialE2EPaymentProvider = (
  mode: E2EPaymentProviderMode
): E2EPaymentProvider => (mode === "fallback" ? "nexi" : mode);

const e2eEnvironmentSchema = Schema.Struct({
  CI: optionalNonEmptyString,
  CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: optionalNonEmptyString,
  DATABASE_URL: nonEmptyString,
  DOTYPOS_API_URL: url,
  DOTYPOS_BRANCH_ID: toEnvironmentSchema(DotyposBranchIdSchema),
  DOTYPOS_CLIENT_ID: toEnvironmentSchema(DotyposClientIdSchema),
  DOTYPOS_CLIENT_SECRET: nonEmptyString,
  DOTYPOS_CLOUD_ID: toEnvironmentSchema(DotyposCloudIdSchema),
  DOTYPOS_EMPLOYEE_ID: toEnvironmentSchema(DotyposEmployeeIdSchema),
  DOTYPOS_REFRESH_TOKEN: nonEmptyString,
  GITHUB_ACTIONS: toEnvironmentSchema(
    Schema.optional(Schema.Literals(["false", "true"]))
  ),
  GITHUB_EVENT_NAME: optionalNonEmptyString,
  GITHUB_RUN_ATTEMPT: optionalPositiveInteger,
  GITHUB_RUN_ID: toEnvironmentSchema(
    Schema.optional(Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/)))
  ),
  GITHUB_STEP_SUMMARY: optionalNonEmptyString,
  LANG: optionalNonEmptyString,
  NEXI_API_ORIGIN: url,
  PATH: optionalNonEmptyString,
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: optionalNonEmptyString,
  TARGET_SHA: toEnvironmentSchema(
    Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)))
  ),
  TMPDIR: optionalNonEmptyString,
  USER: optionalNonEmptyString,
  VERCEL_AUTOMATION_BYPASS_SECRET: optionalNonEmptyString,
  WORKSPACE_E2E_BETTER_AUTH_SECRETS: optionalNonEmptyString,
  WORKSPACE_E2E_BACKEND_PREVIEW_REVISION: optionalNonEmptyString,
  WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN: optionalNonEmptyString,
  WORKSPACE_E2E_AUTOMATION_INVOKER: optionalNonEmptyString,
  WORKSPACE_E2E_VERCEL_TOKEN: optionalNonEmptyString,
  WORKSPACE_E2E_VERCEL_PROJECT: optionalNonEmptyString,
  WORKSPACE_E2E_EXECUTION_CONTEXT: toEnvironmentSchema(
    Schema.optional(Schema.Literals(["ci", "manual"]))
  ),
  WORKSPACE_E2E_BASE_URL: url,
  WORKSPACE_E2E_ALLOCATION_SHARD: optionalAllocationShard,
  WORKSPACE_E2E_PAYMENT_PROVIDER: toEnvironmentSchema(
    e2ePaymentProviderModeSchema.pipe(
      Schema.withDecodingDefault(Effect.succeed("nexi"))
    )
  ),
  WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED: toEnvironmentSchema(
    Schema.optional(Schema.Literals(["true"]))
  ),
  WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL: optionalDirectPostgresUrl,
  WORKSPACE_E2E_DATABASE_ALLOWLIST: nonEmptyString,
  WORKSPACE_E2E_DATABASE_URL_UNPOOLED: nonEmptyString,
  WORKSPACE_E2E_POSTHOG_HOST: optionalUrl,
  WORKSPACE_E2E_POSTHOG_PROJECT_TOKEN: optionalNonEmptyString,
  WORKSPACE_E2E_FLOWS: optionalFlowsInput,
  WORKSPACE_E2E_NIGHTLY_CASES: optionalOptIn,
  WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL: optionalOptIn,
  WORKSPACE_E2E_RECOVER_UNLIMITED_RUN: toEnvironmentSchema(
    Schema.optional(Schema.Literal("45856799102"))
  ),
  WORKSPACE_E2E_RECOVERY_GITHUB_TOKEN: optionalNonEmptyString,
  WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE: toEnvironmentSchema(
    Schema.optional(Schema.Literals(["en-US", "cs-CZ"]))
  ),
  WORKSPACE_E2E_PR_NUMBER: optionalPositiveInteger,
  WORKSPACE_E2E_PROGRESS_DIR: optionalNonEmptyString,
  WORKSPACE_E2E_REVIEW_SCREENSHOTS: optionalOptIn,
  WORKSPACE_E2E_CAMPAIGN_REVIEW_SCREENSHOTS: optionalOptIn,
  WORKSPACE_E2E_RUN_CONTEXT: optionalNonEmptyString,
  WORKSPACE_E2E_TRACE_PARENT: optionalNonEmptyString,
});

export const makeE2EEnvironment = (
  runtimeEnvironment: RuntimeEnvironment = process.env
) =>
  createEnv({
    emptyStringAsUndefined: true,
    onValidationError: () => {
      throw new Error("Invalid workspace E2E environment variables.");
    },
    runtimeEnv: {
      CI: runtimeEnvironment.CI,
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE:
        runtimeEnvironment.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE,
      DATABASE_URL: runtimeEnvironment.DATABASE_URL,
      DOTYPOS_API_URL: runtimeEnvironment.DOTYPOS_API_URL,
      DOTYPOS_BRANCH_ID: runtimeEnvironment.DOTYPOS_BRANCH_ID,
      DOTYPOS_CLIENT_ID: runtimeEnvironment.DOTYPOS_CLIENT_ID,
      DOTYPOS_CLIENT_SECRET: runtimeEnvironment.DOTYPOS_CLIENT_SECRET,
      DOTYPOS_CLOUD_ID: runtimeEnvironment.DOTYPOS_CLOUD_ID,
      DOTYPOS_EMPLOYEE_ID: runtimeEnvironment.DOTYPOS_EMPLOYEE_ID,
      DOTYPOS_REFRESH_TOKEN: runtimeEnvironment.DOTYPOS_REFRESH_TOKEN,
      GITHUB_ACTIONS: runtimeEnvironment.GITHUB_ACTIONS,
      GITHUB_EVENT_NAME: runtimeEnvironment.GITHUB_EVENT_NAME,
      GITHUB_RUN_ATTEMPT: runtimeEnvironment.GITHUB_RUN_ATTEMPT,
      GITHUB_RUN_ID: runtimeEnvironment.GITHUB_RUN_ID,
      GITHUB_STEP_SUMMARY: runtimeEnvironment.GITHUB_STEP_SUMMARY,
      LANG: runtimeEnvironment.LANG,
      NEXI_API_ORIGIN: runtimeEnvironment.NEXI_API_ORIGIN,
      PATH: runtimeEnvironment.PATH,
      PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:
        runtimeEnvironment.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      TARGET_SHA: runtimeEnvironment.TARGET_SHA,
      TMPDIR: runtimeEnvironment.TMPDIR,
      USER: runtimeEnvironment.USER,
      VERCEL_AUTOMATION_BYPASS_SECRET:
        runtimeEnvironment.VERCEL_AUTOMATION_BYPASS_SECRET,
      WORKSPACE_E2E_BETTER_AUTH_SECRETS:
        runtimeEnvironment.WORKSPACE_E2E_BETTER_AUTH_SECRETS,
      WORKSPACE_E2E_BACKEND_PREVIEW_REVISION:
        runtimeEnvironment.WORKSPACE_E2E_BACKEND_PREVIEW_REVISION,
      WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN:
        runtimeEnvironment.WORKSPACE_E2E_AUTOMATION_SCHEDULER_ORIGIN,
      WORKSPACE_E2E_AUTOMATION_INVOKER:
        runtimeEnvironment.WORKSPACE_E2E_AUTOMATION_INVOKER,
      WORKSPACE_E2E_VERCEL_TOKEN: runtimeEnvironment.WORKSPACE_E2E_VERCEL_TOKEN,
      WORKSPACE_E2E_VERCEL_PROJECT:
        runtimeEnvironment.WORKSPACE_E2E_VERCEL_PROJECT,
      WORKSPACE_E2E_BASE_URL: runtimeEnvironment.WORKSPACE_E2E_BASE_URL,
      WORKSPACE_E2E_ALLOCATION_SHARD:
        runtimeEnvironment.WORKSPACE_E2E_ALLOCATION_SHARD,
      WORKSPACE_E2E_PAYMENT_PROVIDER:
        runtimeEnvironment.WORKSPACE_E2E_PAYMENT_PROVIDER,
      WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED:
        runtimeEnvironment.WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED,
      WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL:
        runtimeEnvironment.WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL,
      WORKSPACE_E2E_DATABASE_ALLOWLIST:
        runtimeEnvironment.WORKSPACE_E2E_DATABASE_ALLOWLIST,
      WORKSPACE_E2E_DATABASE_URL_UNPOOLED:
        runtimeEnvironment.WORKSPACE_E2E_DATABASE_URL_UNPOOLED,
      WORKSPACE_E2E_EXECUTION_CONTEXT:
        runtimeEnvironment.WORKSPACE_E2E_EXECUTION_CONTEXT,
      WORKSPACE_E2E_POSTHOG_HOST: runtimeEnvironment.WORKSPACE_E2E_POSTHOG_HOST,
      WORKSPACE_E2E_POSTHOG_PROJECT_TOKEN:
        runtimeEnvironment.WORKSPACE_E2E_POSTHOG_PROJECT_TOKEN,
      WORKSPACE_E2E_FLOWS: runtimeEnvironment.WORKSPACE_E2E_FLOWS,
      WORKSPACE_E2E_NIGHTLY_CASES:
        runtimeEnvironment.WORKSPACE_E2E_NIGHTLY_CASES,
      WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL:
        runtimeEnvironment.WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL,
      WORKSPACE_E2E_RECOVER_UNLIMITED_RUN:
        runtimeEnvironment.WORKSPACE_E2E_RECOVER_UNLIMITED_RUN,
      WORKSPACE_E2E_RECOVERY_GITHUB_TOKEN:
        runtimeEnvironment.WORKSPACE_E2E_RECOVERY_GITHUB_TOKEN,
      WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE:
        runtimeEnvironment.WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE,
      WORKSPACE_E2E_PR_NUMBER: runtimeEnvironment.WORKSPACE_E2E_PR_NUMBER,
      WORKSPACE_E2E_PROGRESS_DIR: runtimeEnvironment.WORKSPACE_E2E_PROGRESS_DIR,
      WORKSPACE_E2E_REVIEW_SCREENSHOTS:
        runtimeEnvironment.WORKSPACE_E2E_REVIEW_SCREENSHOTS,
      WORKSPACE_E2E_CAMPAIGN_REVIEW_SCREENSHOTS:
        runtimeEnvironment.WORKSPACE_E2E_CAMPAIGN_REVIEW_SCREENSHOTS,
      WORKSPACE_E2E_RUN_CONTEXT: runtimeEnvironment.WORKSPACE_E2E_RUN_CONTEXT,
      WORKSPACE_E2E_TRACE_PARENT: runtimeEnvironment.WORKSPACE_E2E_TRACE_PARENT,
    },
    server: e2eEnvironmentSchema.fields,
  });

export type E2EEnvironment = ReturnType<typeof makeE2EEnvironment>;

export type WorkspaceE2EEnvironment = E2EEnvironment & {
  readonly WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL: string;
};

export const makeWorkspaceE2EEnvironment = (
  runtimeEnvironment: RuntimeEnvironment = process.env
): WorkspaceE2EEnvironment => {
  const environment = makeE2EEnvironment(runtimeEnvironment);
  const permitDatabaseUrl =
    environment.WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL;
  if (!permitDatabaseUrl) {
    throw new Error("Invalid workspace E2E environment variables.");
  }
  if (
    unlimitedPassAutoRenewalCaseEnabled(environment) &&
    (environment.WORKSPACE_E2E_FLOWS !== "payments" ||
      environment.WORKSPACE_E2E_PAYMENT_PROVIDER !== "nexi" ||
      environment.WORKSPACE_E2E_EXECUTION_CONTEXT !== "manual" ||
      environment.WORKSPACE_E2E_ALLOCATION_SHARD === undefined ||
      environment.TARGET_SHA === undefined ||
      nightlyCasesEnabled(environment))
  ) {
    throw new Error(
      "Unlimited auto-renewal requires the leased exact-SHA payments flow in manual Nexi mode."
    );
  }
  return {
    ...environment,
    WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL: permitDatabaseUrl,
  };
};

/**
 * Playwright processes decode the same E2E environment, so the launcher
 * forwards only the decoded variables as strings, never its raw process env.
 */
export const toPlaywrightEnvironment = (
  environment: E2EEnvironment
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(environment).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, String(value)]]
    )
  );

/**
 * Instant-navigation suites run without the checkout environment, so they
 * decode only the review screenshot opt-in through this boundary.
 */
export const makeReviewScreenshotEnvironment = (
  runtimeEnvironment: RuntimeEnvironment = process.env
) =>
  createEnv({
    emptyStringAsUndefined: true,
    onValidationError: () => {
      throw new Error("Invalid workspace E2E environment variables.");
    },
    runtimeEnv: {
      WORKSPACE_E2E_REVIEW_SCREENSHOTS:
        runtimeEnvironment.WORKSPACE_E2E_REVIEW_SCREENSHOTS,
    },
    server: { WORKSPACE_E2E_REVIEW_SCREENSHOTS: optionalOptIn },
  });

/**
 * Playwright configs and case registration read only the flow selection
 * through this boundary so `WORKSPACE_E2E_FLOWS` stays decoded in one place.
 */
export const makeInstantNavigationFlowEnvironment = (
  runtimeEnvironment: RuntimeEnvironment = process.env
) =>
  createEnv({
    emptyStringAsUndefined: true,
    onValidationError: () => {
      throw new Error("Invalid workspace E2E environment variables.");
    },
    runtimeEnv: {
      WORKSPACE_E2E_FLOWS: runtimeEnvironment.WORKSPACE_E2E_FLOWS,
      WORKSPACE_E2E_REVIEW_SCREENSHOTS:
        runtimeEnvironment.WORKSPACE_E2E_REVIEW_SCREENSHOTS,
      WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL:
        runtimeEnvironment.WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL,
      WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE:
        runtimeEnvironment.WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE,
    },
    server: {
      WORKSPACE_E2E_FLOWS: optionalFlowsInput,
      WORKSPACE_E2E_REVIEW_SCREENSHOTS: optionalOptIn,
      WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL: optionalOptIn,
      WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE:
        e2eEnvironmentSchema.fields.WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE,
    },
  });

export const workspaceE2EFlowSelection = (
  environment: Pick<E2EEnvironment, "WORKSPACE_E2E_FLOWS">
): WorkspaceE2EFlowSelection =>
  resolveWorkspaceE2EFlowSelection(environment.WORKSPACE_E2E_FLOWS);

export const unlimitedPassAutoRenewalCaseEnabled = (
  environment: Pick<E2EEnvironment, "WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL">
): boolean => environment.WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL === "true";

/**
 * Review screenshots are PR-review artifacts, not test evidence, so a run
 * captures them only when it sets WORKSPACE_E2E_REVIEW_SCREENSHOTS=true.
 */
export const reviewScreenshotsEnabled = (
  environment: Pick<E2EEnvironment, "WORKSPACE_E2E_REVIEW_SCREENSHOTS">
): boolean => environment.WORKSPACE_E2E_REVIEW_SCREENSHOTS === "true";

type UnlimitedPassReviewEnvironment = Pick<
  E2EEnvironment,
  | "WORKSPACE_E2E_REVIEW_SCREENSHOTS"
  | "WORKSPACE_E2E_UNLIMITED_PASS_AUTO_RENEWAL"
  | "WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE"
>;

export const unlimitedPassReviewLocale = (
  environment: UnlimitedPassReviewEnvironment
) =>
  unlimitedPassAutoRenewalCaseEnabled(environment) &&
  reviewScreenshotsEnabled(environment)
    ? (environment.WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE ?? "en-US")
    : undefined;

export const unlimitedPassWorkspaceReviewOnly = (
  environment: UnlimitedPassReviewEnvironment
) => unlimitedPassReviewLocale(environment) === "cs-CZ";

export const unlimitedPassReviewOnly = (
  environment: UnlimitedPassReviewEnvironment
) => unlimitedPassReviewLocale(environment) !== undefined;

/**
 * Nightly cases are too slow for the per-PR gate, so a run includes them
 * only when it sets WORKSPACE_E2E_NIGHTLY_CASES=true.
 */
export const nightlyCasesEnabled = (
  environment: Pick<E2EEnvironment, "WORKSPACE_E2E_NIGHTLY_CASES">
): boolean => environment.WORKSPACE_E2E_NIGHTLY_CASES === "true";

/**
 * Agent evals run on the devbox only. Their harness list is local wiring
 * (agent runtimes, models, paths), so the repository reads only its path.
 * The preview guard needs Vercel deployment read access and the exact commit
 * the preview must be built from.
 */
export const makeAgentEvalEnvironment = (
  runtimeEnvironment: RuntimeEnvironment = process.env
) =>
  createEnv({
    emptyStringAsUndefined: true,
    onValidationError: () => {
      throw new Error(
        "Agent evals need WORKSPACE_AGENT_EVAL_HARNESSES, WORKSPACE_E2E_VERCEL_TOKEN, WORKSPACE_E2E_VERCEL_PROJECT, and TARGET_SHA (the preview's full commit SHA)."
      );
    },
    runtimeEnv: {
      TARGET_SHA: runtimeEnvironment.TARGET_SHA,
      WORKSPACE_AGENT_EVAL_HARNESSES:
        runtimeEnvironment.WORKSPACE_AGENT_EVAL_HARNESSES,
      WORKSPACE_E2E_VERCEL_PROJECT:
        runtimeEnvironment.WORKSPACE_E2E_VERCEL_PROJECT,
      WORKSPACE_E2E_VERCEL_TOKEN: runtimeEnvironment.WORKSPACE_E2E_VERCEL_TOKEN,
    },
    server: {
      TARGET_SHA: toEnvironmentSchema(
        Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/))
      ),
      WORKSPACE_AGENT_EVAL_HARNESSES: nonEmptyString,
      WORKSPACE_E2E_VERCEL_PROJECT: nonEmptyString,
      WORKSPACE_E2E_VERCEL_TOKEN: nonEmptyString,
    },
  });
