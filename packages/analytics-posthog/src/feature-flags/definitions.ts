import {
  Context,
  Effect,
  Layer,
  Option,
  Order,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";
import type { FeatureFlag } from "../generated/effect.gen";
import { PostHogDistinctId, type PostHogProjectId } from "../identifiers";
import { makePostHogManagementClient } from "../management-client";
import {
  PostHogFeatureFlagConfig,
  type PostHogFeatureFlagConfigInput,
} from "./config";
import { PostHogFeatureFlagError } from "./errors";

const pageSize = 100;
const pageRequestTimeout = "10 seconds";

const FeatureFlagFilters = Schema.Struct({
  aggregation_group_type_index: Schema.optionalKey(
    Schema.Union([Schema.Number, Schema.Null])
  ),
  early_exit: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Null])),
  groups: Schema.optionalKey(
    Schema.Union([
      Schema.Array(
        Schema.Struct({
          aggregation_group_type_index: Schema.optionalKey(
            Schema.Union([Schema.Number, Schema.Null])
          ),
          properties: Schema.optionalKey(
            Schema.Union([Schema.Array(Schema.Unknown), Schema.Null])
          ),
          rollout_percentage: Schema.optionalKey(
            Schema.Union([Schema.Number, Schema.Null])
          ),
        })
      ),
      Schema.Null,
    ])
  ),
  multivariate: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        variants: Schema.Array(Schema.Struct({ key: Schema.String })),
      }),
      Schema.Null,
    ])
  ),
  payloads: Schema.optionalKey(
    Schema.Union([Schema.Record(Schema.String, Schema.Json), Schema.Null])
  ),
});

const hasAsciiControlCharacter = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/**
 * PostHog's `exact` matcher applies boolean truthy/falsy coercion to `"true"`
 * and `"false"` literals under v1 matching, and rejects unpaired surrogates.
 * Also reject blank, whitespace-padded, or control-character strings.
 */
const isSafeExactDistinctId = (value: string): boolean => {
  if (value.trim() !== value) return false;
  if (hasAsciiControlCharacter(value)) return false;
  if (!value.isWellFormed()) return false;
  const normalized = value.toLowerCase();
  return normalized !== "true" && normalized !== "false";
};

const SafeExactDistinctId = PostHogDistinctId.check(
  Schema.makeFilter(isSafeExactDistinctId)
);

const OptionalNull = Schema.optional(Schema.Null);
const OptionalFalseOrNull = Schema.optional(
  Schema.NullOr(Schema.Literal(false))
);
const OptionalEmptyArrayOrNull = Schema.optional(
  Schema.NullOr(Schema.Tuple([]))
);
const OptionalStringOrNull = Schema.optional(Schema.NullOr(Schema.String));

const ExactDistinctIdProperty = Schema.Struct({
  cohort_name: OptionalNull,
  dependency_chain: OptionalNull,
  group_type_index: OptionalNull,
  key: Schema.Literal("distinct_id"),
  label: OptionalStringOrNull,
  negation: OptionalFalseOrNull,
  operator: Schema.Literal("exact"),
  type: Schema.Literal("person"),
  value: Schema.Union([
    SafeExactDistinctId,
    Schema.NonEmptyArray(SafeExactDistinctId),
  ]),
});

const ExactDistinctIdGroup = Schema.Struct({
  aggregation_group_type_index: OptionalNull,
  // PostHog assigns a condition ID when the flag is saved.
  condition_id: OptionalStringOrNull,
  description: OptionalStringOrNull,
  exposure_frozen: OptionalFalseOrNull,
  exposure_frozen_cohort: OptionalNull,
  properties: Schema.Tuple([ExactDistinctIdProperty]),
  rollout_percentage: Schema.Literal(100),
  sort_key: OptionalStringOrNull,
  variant: OptionalNull,
});

const ExactDistinctIdFilters = Schema.Struct({
  aggregation_group_type_index: OptionalNull,
  early_exit: OptionalFalseOrNull,
  feature_enrollment: OptionalFalseOrNull,
  groups: Schema.Tuple([ExactDistinctIdGroup]),
  holdout: OptionalNull,
  holdout_groups: OptionalEmptyArrayOrNull,
  multivariate: OptionalNull,
  payloads: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.Never))
  ),
  super_groups: OptionalEmptyArrayOrNull,
});

const ExactDistinctIdFeatureFlag = Schema.Struct({
  active: Schema.Literal(true),
  archived: OptionalFalseOrNull,
  bucketing_identifier: Schema.optional(
    Schema.NullOr(Schema.Literals(["", "distinct_id"]))
  ),
  deleted: OptionalFalseOrNull,
  ensure_experience_continuity: OptionalFalseOrNull,
  evaluation_contexts: OptionalEmptyArrayOrNull,
  // Only the server consumes these rules. Client-only releases stay remote.
  evaluation_runtime: Schema.optional(
    Schema.NullOr(Schema.Literals(["", "all", "server"]))
  ),
  evaluation_tags: OptionalEmptyArrayOrNull,
  experiment_set: OptionalEmptyArrayOrNull,
  experiment_set_metadata: OptionalEmptyArrayOrNull,
  has_encrypted_payloads: OptionalFalseOrNull,
  has_experiment: OptionalFalseOrNull,
  is_remote_configuration: OptionalFalseOrNull,
  rollout_percentage: OptionalNull,
});

const decodeExactDistinctIdFeatureFlag = Schema.decodeUnknownOption(
  ExactDistinctIdFeatureFlag
);
const decodeExactDistinctIdFilters = Schema.decodeUnknownOption(
  ExactDistinctIdFilters,
  { onExcessProperty: "error" }
);

type FeatureFlagSummary = Pick<
  FeatureFlag,
  | "active"
  | "archived"
  | "deleted"
  | "ensure_experience_continuity"
  | "filters"
  | "key"
> &
  Partial<
    Pick<
      FeatureFlag,
      | "bucketing_identifier"
      | "evaluation_contexts"
      | "evaluation_runtime"
      | "experiment_set"
      | "experiment_set_metadata"
      | "has_encrypted_payloads"
      | "is_remote_configuration"
    >
  > & {
    readonly evaluation_tags?: readonly Schema.Json[] | null;
    readonly has_experiment?: boolean | null;
    readonly rollout_percentage?: number | null;
  };

export interface PostHogFeatureFlagDefinition {
  readonly constantEnabledValue?: boolean;
  /** For server decisions only. Never log these or include them in generated files. */
  readonly exactDistinctIds?: readonly PostHogDistinctId[];
  readonly key: string;
  readonly payloads: Readonly<Record<string, Schema.Json>>;
  readonly variants: readonly string[];
}

export type PostHogFeatureFlagPageSource = (input: {
  readonly limit: number;
  readonly offset: number;
  readonly projectId: PostHogProjectId;
}) => Effect.Effect<
  {
    readonly count: number;
    readonly results: readonly FeatureFlagSummary[];
  },
  unknown
>;

interface IPostHogFeatureFlagService {
  readonly listDefinitions: Effect.Effect<
    readonly PostHogFeatureFlagDefinition[],
    PostHogFeatureFlagError
  >;
}

export class PostHogFeatureFlagService extends Context.Service<
  PostHogFeatureFlagService,
  IPostHogFeatureFlagService
>()("@deskohub/analytics-posthog/PostHogFeatureFlagService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const config = yield* PostHogFeatureFlagConfig;
      const httpClient = yield* HttpClient.HttpClient;
      const client = makePostHogManagementClient(httpClient, {
        apiKey: Redacted.make(config.apiKey),
        host: config.host,
      });

      return {
        listDefinitions: listPostHogFeatureFlagDefinitions(
          config.projectId,
          ({ limit, offset, projectId }) =>
            client.featureFlagsList(projectId, {
              params: {
                archived: "false",
                limit,
                offset,
              },
            })
        ),
      } satisfies IPostHogFeatureFlagService;
    })
  );

  static Live = (input: PostHogFeatureFlagConfigInput) =>
    this.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          PostHogFeatureFlagConfig.from(input),
          FetchHttpClient.layer
        )
      )
    );
}

export const loadPostHogFeatureFlagDefinitions = Effect.fn(
  function* (_input: PostHogFeatureFlagConfigInput) {
    const featureFlagService = yield* PostHogFeatureFlagService;
    return yield* featureFlagService.listDefinitions;
  },
  (effect, input) =>
    effect.pipe(Effect.provide(PostHogFeatureFlagService.Live(input)))
);

export const listPostHogFeatureFlagDefinitions = Effect.fn(
  "listPostHogFeatureFlagDefinitions"
)(function* (
  projectId: PostHogProjectId,
  listPage: PostHogFeatureFlagPageSource
) {
  const definitions = new Map<string, PostHogFeatureFlagDefinition>();

  for (let offset = 0; ; offset += pageSize) {
    const page = yield* listPage({
      limit: pageSize,
      offset,
      projectId,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new PostHogFeatureFlagError({
            message: "Could not list PostHog feature flags.",
            cause,
            ...describeListFailure(cause),
          })
      ),
      Effect.timeoutOrElse({
        duration: pageRequestTimeout,
        orElse: () =>
          Effect.fail(
            new PostHogFeatureFlagError({
              message: "PostHog feature flag request timed out.",
              failureCode: "Timeout",
            })
          ),
      })
    );

    for (const featureFlag of page.results) {
      if (featureFlag.archived || featureFlag.deleted) continue;

      const definition = yield* toPostHogFeatureFlagDefinition(featureFlag);
      if (definitions.has(definition.key)) {
        return yield* new PostHogFeatureFlagError({
          message: "PostHog returned the same feature flag key more than once.",
        });
      }
      definitions.set(definition.key, definition);
    }

    if (
      page.results.length < pageSize ||
      offset + page.results.length >= page.count
    ) {
      return [...definitions.values()].toSorted((left, right) =>
        left.key.localeCompare(right.key)
      );
    }
  }
});

/**
 * The status and failed step of a page request, which logs keep while they
 * redact the provider's error text.
 */
const describeListFailure = (
  cause: unknown
): Pick<PostHogFeatureFlagError, "failureCode" | "httpStatus"> => {
  if (!HttpClientError.isHttpClientError(cause)) {
    return Predicate.isTagged(cause, "SchemaError")
      ? { failureCode: "SchemaError" }
      : {};
  }

  const failureCode = cause.reason._tag;
  const httpStatus = cause.response?.status;
  return httpStatus === undefined
    ? { failureCode }
    : { failureCode, httpStatus };
};

const toPostHogFeatureFlagDefinition = Effect.fn(
  "toPostHogFeatureFlagDefinition"
)(function* (featureFlag: FeatureFlagSummary) {
  const key = featureFlag.key.trim();
  if (!key) {
    return yield* new PostHogFeatureFlagError({
      message: "PostHog returned a feature flag with a blank key.",
    });
  }

  const filters = yield* Schema.decodeUnknownEffect(FeatureFlagFilters)(
    featureFlag.filters ?? {}
  ).pipe(
    Effect.mapError(
      () =>
        new PostHogFeatureFlagError({
          message: `PostHog returned invalid filters for feature flag ${JSON.stringify(key)}.`,
        })
    )
  );

  const base = {
    key,
    payloads: filters.payloads ?? {},
    variants: [
      ...new Set(
        (filters.multivariate?.variants ?? [])
          .map((variant) => variant.key.trim())
          .filter(Boolean)
      ),
    ].toSorted((left, right) => left.localeCompare(right)),
  };

  const constantEnabledValue = getConstantEnabledValue(featureFlag, filters);
  if (constantEnabledValue !== undefined) {
    return {
      ...base,
      constantEnabledValue,
    } satisfies PostHogFeatureFlagDefinition;
  }

  const exactDistinctIds = getExactDistinctIds(featureFlag);
  if (exactDistinctIds !== undefined) {
    return {
      ...base,
      exactDistinctIds,
    } satisfies PostHogFeatureFlagDefinition;
  }

  return base satisfies PostHogFeatureFlagDefinition;
});

/**
 * Extracts exact person `distinct_id` targets only when the entire enabled flag
 * is provably one 100% boolean release condition over `distinct_id` with no
 * extra constraints, overrides, or unsupported filter fields.
 */
const getExactDistinctIds = (
  featureFlag: FeatureFlagSummary
): readonly PostHogDistinctId[] | undefined => {
  if (Option.isNone(decodeExactDistinctIdFeatureFlag(featureFlag))) {
    return undefined;
  }

  const parsedFilters = decodeExactDistinctIdFilters(featureFlag.filters);
  if (Option.isNone(parsedFilters)) return undefined;

  const rawValue = parsedFilters.value.groups[0].properties[0].value;
  const values = Predicate.isString(rawValue) ? [rawValue] : rawValue;
  return [...new Set(values)].toSorted(Order.String);
};

const getConstantEnabledValue = (
  featureFlag: FeatureFlagSummary,
  filters: FeatureFlagFilters
): boolean | undefined => {
  if (featureFlag.active === false) return false;
  if (
    featureFlag.active !== true ||
    featureFlag.ensure_experience_continuity === true
  ) {
    return undefined;
  }

  return getConstantReleaseValue(filters);
};

type FeatureFlagFilters = typeof FeatureFlagFilters.Type;
type FeatureFlagReleaseGroup = NonNullable<
  FeatureFlagFilters["groups"]
>[number];

/**
 * The value every person gets from an active flag's release conditions, when
 * the conditions alone settle it.
 */
const getConstantReleaseValue = (
  filters: FeatureFlagFilters
): boolean | undefined => {
  const groups = filters.groups ?? [];
  // Missing release fields have defaults. Explicit nulls are ambiguous.
  if (
    groups.some(
      (group) => group.rollout_percentage === null || group.properties === null
    )
  )
    return undefined;
  if (groups.length > 0 && groups.every(releasesToNobody)) return false;
  if (filters.aggregation_group_type_index != null) return undefined;
  if ((filters.multivariate?.variants.length ?? 0) > 0) return undefined;

  return getUnconditionalReleaseValue(groups, filters.early_exit === true);
};

/**
 * True when a group releasing to everyone is reached by every person: with
 * early exit, each earlier group must release to everyone it matches too.
 */
const getUnconditionalReleaseValue = (
  groups: readonly FeatureFlagReleaseGroup[],
  earlyExit: boolean
): true | undefined => {
  const unconditionalIndex = groups.findIndex(releasesToEveryone);
  if (unconditionalIndex < 0) return undefined;
  if (!earlyExit) return true;

  return groups.slice(0, unconditionalIndex).every(releasesToAllMatched)
    ? true
    : undefined;
};

const releasePercentage = (group: FeatureFlagReleaseGroup) =>
  group.rollout_percentage ?? 100;

const releasesToNobody = (group: FeatureFlagReleaseGroup) =>
  releasePercentage(group) <= 0;

const releasesToAllMatched = (group: FeatureFlagReleaseGroup) =>
  releasePercentage(group) >= 100;

const releasesToEveryone = (group: FeatureFlagReleaseGroup) =>
  group.aggregation_group_type_index == null &&
  (group.properties?.length ?? 0) === 0 &&
  releasesToAllMatched(group);

export { PostHogFeatureFlagError } from "./errors";

/** The log fields that classify a flag failure without its provider text. */
export const postHogFeatureFlagFailureLogFields = ({
  cause,
  failureCode,
  httpStatus,
}: PostHogFeatureFlagError) => ({ cause, failureCode, httpStatus });
