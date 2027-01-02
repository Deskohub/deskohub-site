import type { StandardSchemaV1 } from "@standard-schema/spec";
import { createEnv } from "@t3-oss/env-core";
import { Predicate } from "effect";

/** Messages that replace an issue's own, which may echo a configured secret. */
const sanitizedIssueMessages = [
  [
    "POSTHOG_FEATURE_FLAG_OVERRIDES",
    "Invalid PostHog feature flag override configuration.",
  ],
  ["BETTER_AUTH_SECRETS", "Invalid Better Auth secret configuration."],
  [
    "REVIEW_ACCOUNT_CREDENTIALS",
    "Invalid review account credential configuration.",
  ],
  ["GOOGLE_CLIENT_SECRET", "Invalid Google sign-in configuration."],
  [
    "IGLOOHOME_CLIENT_SECRET",
    "Invalid Igloohome client credential configuration.",
  ],
  ["EMAIL_API_KEY", "Invalid email delivery configuration."],
  [
    "ANALYTICS_WAREHOUSE_SOURCE_TOKEN",
    "Invalid analytics warehouse source token configuration.",
  ],
] as const;

/**
 * Validation options every Workspace environment host shares: failures are
 * reported without echoing configured values, and server variables are
 * unreadable on the client.
 */
const workspaceEnvValidationOptions = {
  emptyStringAsUndefined: true,
  onValidationError: (issues: readonly StandardSchemaV1.Issue[]): never => {
    const sanitizedIssues = issues.map((issue) => {
      const hasPath = (key: string) =>
        issue.path?.some((segment) =>
          Predicate.isObject(segment) ? segment.key === key : segment === key
        );
      const sanitized = sanitizedIssueMessages.find(([key]) => hasPath(key));
      return sanitized === undefined
        ? issue
        : { ...issue, message: sanitized[1] };
    });

    throw new Error(
      `Invalid workspace environment variables: ${JSON.stringify(sanitizedIssues, null, 2)}`
    );
  },
  onInvalidAccess: (variable: string): never => {
    throw new Error(
      `Attempted to access server-side workspace environment variable '${variable}' on the client`
    );
  },
} as const;

/**
 * Validates a runtime environment against the contract of the host that reads
 * it. A host that rewrites environment reads at build time, such as Next,
 * supplies its own statically named reads as `runtimeEnv`.
 */
export const createWorkspaceEnv = <
  Environment extends StandardSchemaV1<object, object>,
>({
  environmentSchema,
  runtimeEnv,
}: {
  readonly environmentSchema: Environment;
  readonly runtimeEnv: Readonly<Record<string, string | undefined>>;
}) =>
  createEnv({
    server: {},
    clientPrefix: "NEXT_PUBLIC_",
    client: {},
    runtimeEnv: { ...runtimeEnv },
    createFinalSchema: () => environmentSchema,
    ...workspaceEnvValidationOptions,
  });
