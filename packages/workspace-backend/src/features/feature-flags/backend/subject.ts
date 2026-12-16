import type { PostHogFeatureFlagSubject } from "@deskohub/analytics-posthog/feature-flags/node";
import { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import { isPostHogAccountDistinctId } from "@deskohub/workspace-domain/features/account/posthog-account-distinct-id";
import { Effect, Option } from "effect";
import {
  readVisitorIdentity,
  type VisitorIdentity,
} from "../../../shared/backend/analytics/visitor-identity";
import {
  CurrentFeatureFlagAccount,
  CurrentVisitorIdentity,
  CurrentWorkspaceRequestHeaders,
  type FeatureFlagAccount,
} from "../../../shared/backend/workspace-request-context";
import { readRequestHeaders } from "../../../shared/request-headers";

/**
 * The non-recording subject of every anonymous visitor and of work that serves
 * no visitor. Remote reads for this fixed subject can be shared across
 * requests because account rules are evaluated separately.
 */
export const workspaceReleaseSubject = {
  distinctId: PostHogDistinctId.make("deskohub-workspace:global-release"),
  sendFeatureFlagEvents: false,
} as const satisfies PostHogFeatureFlagSubject;

/** Who flags are evaluated for, and for which request. */
export interface FeatureFlagAudience {
  readonly subject: PostHogFeatureFlagSubject;
  /** Only the signed-in, consented account can match an account rule. */
  readonly account?: PostHogDistinctId;
  /**
   * The request being served, as an identity for sharing one evaluation
   * across its runs: Next's request headers, one object per request, else
   * the headers its boundary captured. None for a run outside any request,
   * such as a task.
   */
  readonly request: WeakKey | undefined;
}

type WebsiteAccount = (headers: Headers) => FeatureFlagAccount | undefined;

/**
 * The consented visitor of the request being served, or a non-recording
 * global subject for an anonymous visitor or a run outside any request.
 */
export const getCurrentFeatureFlagAudience = Effect.fn(
  "getCurrentFeatureFlagAudience"
)(
  function* (websiteAccount: WebsiteAccount | undefined) {
    const resolvedVisitor = yield* CurrentVisitorIdentity;
    const capturedHeaders = yield* CurrentWorkspaceRequestHeaders;
    if (capturedHeaders === undefined) {
      if (Option.isSome(resolvedVisitor)) {
        // A boundary that captured no request, such as a task's.
        return audienceOf(resolvedVisitor.value, undefined);
      }
      const headers = yield* readRequestHeaders;
      return yield* requestAudience(
        headers,
        yield* readVisitorIdentity(headers),
        headers,
        websiteAccount
      );
    }
    const visitor = Option.isSome(resolvedVisitor)
      ? resolvedVisitor.value
      : yield* readVisitorIdentity(capturedHeaders);
    // A route boundary captures its `Request`'s own headers, a different
    // object from Next's, which the request's other runs read.
    const request = yield* readRequestHeaders.pipe(
      Effect.orElseSucceed(() => capturedHeaders)
    );
    return yield* requestAudience(
      capturedHeaders,
      visitor,
      request,
      websiteAccount
    );
  },
  Effect.catch((error) =>
    Effect.logWarning(error.message, { cause: error.cause }).pipe(
      Effect.as<FeatureFlagAudience>({
        subject: workspaceReleaseSubject,
        request: undefined,
      })
    )
  )
);

const requestAudience = Effect.fnUntraced(function* (
  headers: Headers,
  visitor: VisitorIdentity,
  request: Headers,
  websiteAccount?: WebsiteAccount
) {
  const account =
    (yield* CurrentFeatureFlagAccount) ?? websiteAccount?.(headers);
  if (!account) return audienceOf(visitor, request);
  const distinctId = yield* account;
  if (!distinctId) return { subject: workspaceReleaseSubject, request };
  return {
    subject: { distinctId, sendFeatureFlagEvents: true },
    account: distinctId,
    request,
  } satisfies FeatureFlagAudience;
});

// An analytics cookie or tracing header alone can never name an account.
const audienceOf = (
  { distinctId }: VisitorIdentity,
  request: WeakKey | undefined
): FeatureFlagAudience => ({
  subject:
    distinctId && !isPostHogAccountDistinctId(distinctId)
      ? { distinctId, sendFeatureFlagEvents: true }
      : workspaceReleaseSubject,
  request,
});
