import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect, Fiber, type Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { PostHogDistinctId, PostHogProjectId } from "../identifiers";
import {
  listPostHogFeatureFlagDefinitions,
  loadPostHogFeatureFlagDefinitions,
  type PostHogFeatureFlagDefinition,
  type PostHogFeatureFlagPageSource,
} from "./definitions";

type PageResultFlag = Effect.Success<
  ReturnType<PostHogFeatureFlagPageSource>
>["results"][number];

describe("listPostHogFeatureFlagDefinitions", () => {
  const projectId = PostHogProjectId.make("project");

  test("paginates, excludes deleted flags, and normalizes definitions", async () => {
    const calls: number[] = [];
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      key: `flag-${index.toString().padStart(3, "0")}`,
    }));
    const listPage: PostHogFeatureFlagPageSource = ({ offset }) => {
      calls.push(offset);
      return Effect.succeed(
        offset === 0
          ? { count: 102, results: firstPage }
          : {
              count: 102,
              results: [
                {
                  key: "z-variant",
                  filters: {
                    multivariate: {
                      variants: [
                        { key: " treatment " },
                        { key: "control" },
                        { key: "control" },
                      ],
                    },
                    payloads: { treatment: '{"capacity":8}' },
                  },
                },
                { key: "deleted", deleted: true },
              ],
            }
      );
    };

    const definitions = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, listPage)
    );

    expect(calls).toEqual([0, 100]);
    expect(definitions).toHaveLength(101);
    expect(definitions.at(-1)).toEqual({
      constantEnabledValue: undefined,
      key: "z-variant",
      payloads: { treatment: '{"capacity":8}' },
      variants: ["control", "treatment"],
    });
  });

  test("classifies only provably constant boolean evaluations", async () => {
    const definitions = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({
          count: 8,
          results: [
            { key: "inactive", active: false },
            {
              key: "off",
              active: true,
              filters: { groups: [{ properties: [], rollout_percentage: 0 }] },
            },
            {
              key: "on",
              active: true,
              filters: {
                groups: [{ properties: [], rollout_percentage: 100 }],
              },
            },
            {
              key: "partial",
              active: true,
              filters: {
                groups: [{ properties: [], rollout_percentage: 50 }],
              },
            },
            {
              key: "targeted",
              active: true,
              filters: {
                groups: [
                  {
                    properties: [{ key: "plan", value: "paid" }],
                    rollout_percentage: 100,
                  },
                ],
              },
            },
            {
              key: "targeted-then-global",
              active: true,
              filters: {
                groups: [
                  {
                    properties: [{ key: "plan", value: "paid" }],
                    rollout_percentage: 100,
                  },
                  { properties: [], rollout_percentage: 100 },
                ],
              },
            },
            {
              key: "continuity",
              active: true,
              ensure_experience_continuity: true,
              filters: { groups: [{ properties: [], rollout_percentage: 0 }] },
            },
            {
              key: "variant",
              active: true,
              filters: {
                groups: [{ properties: [], rollout_percentage: 100 }],
                multivariate: {
                  variants: [{ key: "control" }, { key: "treatment" }],
                },
              },
            },
          ] as const,
        })
      )
    );

    expect(
      Object.fromEntries(
        definitions.map(({ constantEnabledValue, key }) => [
          key,
          constantEnabledValue,
        ])
      )
    ).toEqual({
      continuity: undefined,
      inactive: false,
      off: false,
      on: true,
      partial: undefined,
      targeted: undefined,
      "targeted-then-global": true,
      variant: undefined,
    });
  });

  test("classifies early-exit, group-aggregated and default-rollout release conditions", async () => {
    const unconditional = { properties: [], rollout_percentage: 100 };
    const targeted = {
      properties: [{ key: "plan", value: "paid" }],
      rollout_percentage: 100,
    };
    const definitions = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({
          count: 8,
          results: [
            { key: "unknown-activity", filters: { groups: [unconditional] } },
            { key: "default-rollout", active: true, filters: { groups: [{}] } },
            {
              key: "default-rollout-continuity-off",
              active: true,
              ensure_experience_continuity: false,
              filters: { groups: [{ properties: [] }] },
            },
            {
              key: "group-aggregated",
              active: true,
              filters: {
                aggregation_group_type_index: 0,
                groups: [unconditional],
              },
            },
            {
              key: "group-aggregated-condition",
              active: true,
              filters: {
                groups: [{ ...unconditional, aggregation_group_type_index: 1 }],
              },
            },
            {
              key: "early-exit-after-full-release",
              active: true,
              filters: { early_exit: true, groups: [targeted, unconditional] },
            },
            {
              key: "early-exit-after-partial-release",
              active: true,
              filters: {
                early_exit: true,
                groups: [
                  { ...targeted, rollout_percentage: 50 },
                  unconditional,
                ],
              },
            },
            {
              key: "nobody-across-groups",
              active: true,
              filters: {
                aggregation_group_type_index: 0,
                groups: [
                  { properties: [], rollout_percentage: 0 },
                  { ...targeted, rollout_percentage: -1 },
                ],
              },
            },
          ] as const,
        })
      )
    );

    expect(
      Object.fromEntries(
        definitions.map(({ constantEnabledValue, key }) => [
          key,
          constantEnabledValue,
        ])
      )
    ).toEqual({
      "default-rollout": true,
      "default-rollout-continuity-off": true,
      "early-exit-after-full-release": true,
      "early-exit-after-partial-release": undefined,
      "group-aggregated": undefined,
      "group-aggregated-condition": undefined,
      "nobody-across-groups": false,
      "unknown-activity": undefined,
    });
  });

  test("does not classify an active flag without release conditions", async () => {
    const [definition] = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({ count: 1, results: [{ key: "empty", active: true }] })
      )
    );

    expect(definition?.constantEnabledValue).toBeUndefined();
  });

  test("fails a stalled page request", async () => {
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* listPostHogFeatureFlagDefinitions(
          projectId,
          () => Effect.never
        ).pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer()))
    );

    expect(error).toMatchObject({
      _tag: "PostHogFeatureFlagError",
      message: "PostHog feature flag request timed out.",
    });
  });

  test("keeps the HTTP status of a refused list request", async () => {
    const refuse = Object.assign(
      async () => new Response(null, { status: 429 }),
      { preconnect: globalThis.fetch.preconnect }
    );

    const error = await Effect.runPromise(
      loadPostHogFeatureFlagDefinitions({
        apiKey: "synthetic-api-key",
        host: new URL("https://posthog.example"),
        projectId,
      }).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, refuse))
    );

    expect(error).toMatchObject({
      _tag: "PostHogFeatureFlagError",
      failureCode: "StatusCodeError",
      httpStatus: 429,
    });
  });

  test("fails through the Effect error channel for duplicate keys", async () => {
    const result = await Effect.runPromiseExit(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({
          count: 2,
          results: [{ key: "duplicate" }, { key: "duplicate" }],
        })
      )
    );

    expect(result._tag).toBe("Failure");
  });

  test("extracts exactDistinctIds for verifiable single-condition person distinct_id releases", async () => {
    const results: readonly PageResultFlag[] = [
      {
        key: "exact-array",
        active: true,
        filters: {
          groups: [
            {
              properties: [
                {
                  type: "person",
                  key: "distinct_id",
                  operator: "exact",
                  value: [
                    "workspace-account:synthetic-b",
                    "workspace-account:synthetic-a",
                    "workspace-account:synthetic-b",
                  ],
                },
              ],
              rollout_percentage: 100,
            },
          ],
        },
      },
      {
        key: "exact-literal-string",
        active: true,
        filters: {
          groups: [
            {
              properties: [
                {
                  type: "person",
                  key: "distinct_id",
                  operator: "exact",
                  value: "workspace-account:synthetic-single",
                },
              ],
              rollout_percentage: 100,
            },
          ],
        },
      },
      {
        key: "exact-with-benign-posthog-defaults",
        active: true,
        archived: false,
        bucketing_identifier: "distinct_id",
        deleted: false,
        ensure_experience_continuity: false,
        evaluation_contexts: [],
        evaluation_runtime: "all",
        experiment_set: [],
        experiment_set_metadata: [],
        has_encrypted_payloads: false,
        is_remote_configuration: false,
        filters: {
          aggregation_group_type_index: null,
          early_exit: false,
          feature_enrollment: false,
          groups: [
            {
              aggregation_group_type_index: null,
              description: "Synthetic test accounts",
              exposure_frozen: false,
              exposure_frozen_cohort: null,
              properties: [
                {
                  cohort_name: null,
                  dependency_chain: null,
                  group_type_index: null,
                  key: "distinct_id",
                  label: "distinct_id",
                  negation: false,
                  operator: "exact",
                  type: "person",
                  value: ["workspace-account:synthetic-default"],
                },
              ],
              rollout_percentage: 100,
              sort_key: "a0",
              variant: null,
            },
          ],
          holdout: null,
          holdout_groups: [],
          multivariate: null,
          payloads: {},
          super_groups: [],
        },
      },
    ];

    const definitions = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({ count: results.length, results })
      )
    );

    const byKey = new Map(
      definitions.map((definition) => [definition.key, definition])
    );

    const arrayDefinition = byKey.get("exact-array");
    const arrayIds: readonly PostHogDistinctId[] | undefined =
      arrayDefinition?.exactDistinctIds;
    expect(arrayIds).toEqual([
      PostHogDistinctId.make("workspace-account:synthetic-a"),
      PostHogDistinctId.make("workspace-account:synthetic-b"),
    ]);
    expect(arrayDefinition).toEqual({
      exactDistinctIds: [
        PostHogDistinctId.make("workspace-account:synthetic-a"),
        PostHogDistinctId.make("workspace-account:synthetic-b"),
      ],
      key: "exact-array",
      payloads: {},
      variants: [],
    });
    expect(
      arrayDefinition && Object.hasOwn(arrayDefinition, "constantEnabledValue")
    ).toBe(false);

    const stringDefinition = byKey.get("exact-literal-string");
    expect(stringDefinition).toEqual({
      exactDistinctIds: [
        PostHogDistinctId.make("workspace-account:synthetic-single"),
      ],
      key: "exact-literal-string",
      payloads: {},
      variants: [],
    });

    const defaultsDefinition = byKey.get("exact-with-benign-posthog-defaults");
    expect(defaultsDefinition?.exactDistinctIds).toEqual([
      PostHogDistinctId.make("workspace-account:synthetic-default"),
    ]);
    expect(defaultsDefinition?.constantEnabledValue).toBeUndefined();
  });

  test("gives constant classification and inactive/archived filtering priority and omits undefined fields", async () => {
    const exactProperty = {
      type: "person",
      key: "distinct_id",
      operator: "exact",
      value: ["workspace-account:synthetic-priority"],
    };
    const definitions = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({
          count: 7,
          results: [
            {
              key: "archived-exact",
              active: true,
              archived: true,
              filters: {
                groups: [
                  { properties: [exactProperty], rollout_percentage: 100 },
                ],
              },
            },
            {
              key: "deleted-exact",
              active: true,
              deleted: true,
              filters: {
                groups: [
                  { properties: [exactProperty], rollout_percentage: 100 },
                ],
              },
            },
            {
              key: "inactive-exact",
              active: false,
              filters: {
                groups: [
                  { properties: [exactProperty], rollout_percentage: 100 },
                ],
              },
            },
            {
              key: "unknown-activity-exact",
              filters: {
                groups: [
                  { properties: [exactProperty], rollout_percentage: 100 },
                ],
              },
            },
            {
              key: "exact-zero-rollout",
              active: true,
              filters: {
                groups: [
                  { properties: [exactProperty], rollout_percentage: 0 },
                ],
              },
            },
            {
              key: "exact-then-global-on",
              active: true,
              filters: {
                groups: [
                  { properties: [exactProperty], rollout_percentage: 100 },
                  { properties: [], rollout_percentage: 100 },
                ],
              },
            },
            {
              key: "regular-global-on",
              active: true,
              filters: {
                groups: [{ properties: [], rollout_percentage: 100 }],
              },
            },
          ],
        })
      )
    );

    const byKey = new Map(
      definitions.map((definition) => [definition.key, definition])
    );

    expect(byKey.has("archived-exact")).toBe(false);
    expect(byKey.has("deleted-exact")).toBe(false);

    expect(byKey.get("inactive-exact")).toEqual({
      constantEnabledValue: false,
      key: "inactive-exact",
      payloads: {},
      variants: [],
    });
    expect(byKey.get("exact-zero-rollout")).toEqual({
      constantEnabledValue: false,
      key: "exact-zero-rollout",
      payloads: {},
      variants: [],
    });
    expect(byKey.get("exact-then-global-on")).toEqual({
      constantEnabledValue: true,
      key: "exact-then-global-on",
      payloads: {},
      variants: [],
    });
    expect(byKey.get("regular-global-on")).toEqual({
      constantEnabledValue: true,
      key: "regular-global-on",
      payloads: {},
      variants: [],
    });
    expect(byKey.get("unknown-activity-exact")).toEqual({
      key: "unknown-activity-exact",
      payloads: {},
      variants: [],
    });

    for (const definition of definitions) {
      expect(Object.hasOwn(definition, "exactDistinctIds")).toBe(false);
      expectNoUndefinedOwnProperties(definition);
    }
  });

  test("conservatively omits exactDistinctIds for unsupported, ambiguous, or malformed targeting without failing the list", async () => {
    const validId = "workspace-account:synthetic-valid";
    const validProperty = {
      type: "person",
      key: "distinct_id",
      operator: "exact",
      value: [validId],
    };
    const validGroup = {
      properties: [validProperty],
      rollout_percentage: 100,
    };
    const sparseValues: string[] = [];
    sparseValues[1] = "workspace-account:synthetic-sparse";

    type Changes = Readonly<Record<string, Schema.Json>>;
    const withFlag = (
      key: string,
      changes: Partial<PageResultFlag>
    ): PageResultFlag => ({
      key,
      active: true,
      filters: { groups: [validGroup] },
      ...changes,
    });
    const withFilters = (key: string, changes: Changes) =>
      withFlag(key, {
        filters: { groups: [validGroup], ...changes },
      });
    const withGroup = (key: string, changes: Changes) =>
      withFilters(key, {
        groups: [{ ...validGroup, ...changes }],
      });
    const withProperty = (key: string, changes: Changes) =>
      withGroup(key, {
        properties: [{ ...validProperty, ...changes }],
      });

    const unsupportedResults: readonly PageResultFlag[] = [
      withFilters("multiple-exact-groups", {
        groups: [
          validGroup,
          {
            properties: [
              {
                type: "person",
                key: "distinct_id",
                operator: "exact",
                value: ["workspace-account:synthetic-second"],
              },
            ],
            rollout_percentage: 100,
          },
        ],
      }),
      withFilters("exact-plus-zero-group", {
        groups: [validGroup, { properties: [], rollout_percentage: 0 }],
      }),
      withGroup("multiple-properties", {
        properties: [
          validProperty,
          { type: "person", key: "plan", operator: "exact", value: ["paid"] },
        ],
      }),
      withFilters("flag-group-aggregation", {
        aggregation_group_type_index: 0,
      }),
      withGroup("condition-group-aggregation", {
        aggregation_group_type_index: 1,
      }),
      withProperty("property-group-type-index", { group_type_index: 0 }),
      withProperty("property-type-group", { type: "group" }),
      withProperty("cohort-property", {
        type: "cohort",
        key: "id",
        operator: "in",
        value: 42,
      }),
      withProperty("property-with-cohort-name", {
        cohort_name: "synthetic-cohort",
      }),
      withProperty("flag-dependency-property", {
        type: "flag",
        key: "other_flag",
        operator: "flag_evaluates_to",
        value: true,
      }),
      withProperty("property-with-dependency-chain", {
        dependency_chain: ["other_flag"],
      }),
      withGroup("exposure-frozen-group", {
        exposure_frozen: true,
        exposure_frozen_cohort: 9,
      }),
      withFlag("experience-continuity", { ensure_experience_continuity: true }),
      withFilters("multivariate-variants", {
        multivariate: { variants: [{ key: "control" }] },
      }),
      withFilters("multivariate-empty-object", {
        multivariate: { variants: [] },
      }),
      withGroup("group-variant-override", { variant: "control" }),
      withGroup("group-empty-variant-override", { variant: "" }),
      withFilters("non-empty-payload", {
        payloads: { true: '{"enabled":true}' },
      }),
      withFlag("experiment-set-non-empty", { experiment_set: [7] }),
      withFlag("remote-configuration-flag", { is_remote_configuration: true }),
      withFlag("encrypted-payloads-flag", { has_encrypted_payloads: true }),
      withFlag("evaluation-contexts-restricted", {
        evaluation_contexts: ["web"],
      }),
      withFlag("evaluation-runtime-client-only", {
        evaluation_runtime: "client",
      }),
      withFlag("bucketing-device-id", { bucketing_identifier: "device_id" }),
      withFlag("top-level-rollout-override", { rollout_percentage: 50 }),
      withFlag("has-experiment-true", { has_experiment: true }),
      withFlag("evaluation-tags-restricted", { evaluation_tags: ["web"] }),
      withFilters("absent-rollout-percentage", {
        groups: [{ properties: [validProperty] }],
      }),
      withGroup("null-rollout-percentage", { rollout_percentage: null }),
      withGroup("fractional-rollout-percentage", { rollout_percentage: 99.5 }),
      withGroup("partial-rollout-percentage", { rollout_percentage: 50 }),
      withGroup("over-100-rollout-percentage", { rollout_percentage: 101 }),
      withProperty("operator-is-not", { operator: "is_not" }),
      withProperty("operator-icontains", { operator: "icontains" }),
      withGroup("operator-omitted", {
        properties: [{ type: "person", key: "distinct_id", value: [validId] }],
      }),
      withProperty("property-negation-true", { negation: true }),
      withProperty("property-unknown-negated-flag", { negated: true }),
      withGroup("property-type-omitted", {
        properties: [
          { key: "distinct_id", operator: "exact", value: [validId] },
        ],
      }),
      withProperty("property-wrong-key", { key: "$distinct_id" }),
      withProperty("empty-value-array", { value: [] }),
      withProperty("empty-value-string", { value: "" }),
      withProperty("blank-value-string", { value: "   " }),
      withProperty("whitespace-padded-value", {
        value: [" workspace-account:synthetic-padded "],
      }),
      withProperty("boolean-coercion-literal-true", { value: "true" }),
      withProperty("boolean-coercion-array-false", {
        value: [validId, "FALSE"],
      }),
      withProperty("mixed-empty-element-in-array", { value: [validId, ""] }),
      withProperty("non-string-element-in-array", { value: [validId, 42] }),
      withProperty("numeric-value", { value: 42 }),
      withProperty("control-character-value", {
        value: ["workspace-account:synthetic\nid"],
      }),
      withProperty("unpaired-surrogate-value", {
        value: ["workspace-account:\ud800"],
      }),
      withProperty("sparse-value-array", { value: sparseValues }),
      withGroup("malformed-property-primitive", {
        properties: ["not-a-property"],
      }),
      withFilters("early-exit-enabled", { early_exit: true }),
      withFilters("feature-enrollment-enabled", { feature_enrollment: true }),
      withFilters("super-groups-present", {
        super_groups: [{ properties: [], rollout_percentage: 100 }],
      }),
      withFilters("holdout-present", {
        holdout: { id: 1, exclusion_percentage: 10 },
      }),
      withFilters("holdout-groups-present", {
        holdout_groups: [{ properties: [], rollout_percentage: 10 }],
      }),
      withFilters("filters-version-2", { version: 2 }),
      withFilters("unknown-filter-constraint", { unknown_constraint: true }),
      withGroup("unknown-group-constraint", { unknown_group_constraint: true }),
      withProperty("unknown-property-constraint", {
        unknown_property_constraint: true,
      }),
    ];

    const definitions = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({
          count: unsupportedResults.length + 1,
          results: [
            ...unsupportedResults,
            {
              key: "still-valid-neighbor",
              active: true,
              filters: { groups: [validGroup] },
            },
          ],
        })
      )
    );

    expect(definitions).toHaveLength(unsupportedResults.length + 1);

    const byKey = new Map(
      definitions.map((definition) => [definition.key, definition])
    );

    expect(byKey.get("still-valid-neighbor")?.exactDistinctIds).toEqual([
      PostHogDistinctId.make("workspace-account:synthetic-valid"),
    ]);

    for (const unsupported of unsupportedResults) {
      const definition = byKey.get(unsupported.key);
      expect(definition).toBeDefined();
      expect(definition?.exactDistinctIds).toBeUndefined();
      expect(definition && Object.hasOwn(definition, "exactDistinctIds")).toBe(
        false
      );
      expect(definition?.constantEnabledValue).toBeUndefined();
      if (definition) expectNoUndefinedOwnProperties(definition);
    }
  });

  test("preserves raw filter constraints and runtime restrictions across the management HTTP client", async () => {
    const syntheticEmail = testEmailAddress("synthetic-flag-reader");
    const makeRawFlag = (
      id: number,
      key: string,
      overrides: {
        readonly evaluation_runtime?: "all" | "client" | "server";
        readonly filters: Readonly<Record<string, Schema.Json>>;
      }
    ) => ({
      id,
      key,
      active: true,
      archived: false,
      deleted: false,
      created_by: {
        id: 1,
        uuid: "00000000-0000-4000-8000-000000000001",
        email: syntheticEmail,
        hedgehog_config: null,
      },
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      last_called_at: null,
      last_modified_by: {
        id: 1,
        uuid: "00000000-0000-4000-8000-000000000001",
        email: syntheticEmail,
        hedgehog_config: null,
      },
      ensure_experience_continuity: false,
      experiment_set: [],
      experiment_set_metadata: [],
      surveys: null,
      features: [],
      can_edit: true,
      evaluation_contexts: [],
      usage_dashboard: 0,
      user_access_level: null,
      status: "ACTIVE",
      evaluation_runtime: "all",
      bucketing_identifier: "distinct_id",
      is_remote_configuration: false,
      has_encrypted_payloads: false,
      is_used_in_replay_settings: false,
      is_eligible_for_experiment: false,
      ...overrides,
    });

    const exactProperty = {
      type: "person",
      key: "distinct_id",
      operator: "exact",
      value: ["workspace-account:synthetic-http"],
    };
    const exactGroup = {
      aggregation_group_type_index: null,
      properties: [exactProperty],
      rollout_percentage: 100,
      variant: null,
    };

    const respond = Object.assign(
      async () =>
        new Response(
          JSON.stringify({
            count: 5,
            next: null,
            previous: null,
            results: [
              makeRawFlag(1, "http-exact", {
                filters: {
                  aggregation_group_type_index: null,
                  groups: [exactGroup],
                  multivariate: null,
                  payloads: {},
                },
              }),
              makeRawFlag(2, "http-hidden-holdout", {
                filters: {
                  aggregation_group_type_index: null,
                  groups: [exactGroup],
                  holdout: { id: 3, exclusion_percentage: 5 },
                  multivariate: null,
                  payloads: {},
                },
              }),
              makeRawFlag(3, "http-hidden-variant", {
                filters: {
                  aggregation_group_type_index: null,
                  groups: [{ ...exactGroup, variant: "control" }],
                  multivariate: null,
                  payloads: {},
                },
              }),
              makeRawFlag(4, "http-hidden-negation", {
                filters: {
                  aggregation_group_type_index: null,
                  groups: [
                    {
                      ...exactGroup,
                      properties: [{ ...exactProperty, negation: true }],
                    },
                  ],
                  multivariate: null,
                  payloads: {},
                },
              }),
              makeRawFlag(5, "http-server-only-runtime", {
                evaluation_runtime: "server",
                filters: {
                  aggregation_group_type_index: null,
                  groups: [{ ...exactGroup, condition_id: "synthetic-rule01" }],
                  early_exit: false,
                },
              }),
            ],
          }),
          { headers: { "content-type": "application/json" } }
        ),
      { preconnect: globalThis.fetch.preconnect }
    );

    const definitions = await Effect.runPromise(
      loadPostHogFeatureFlagDefinitions({
        apiKey: "synthetic-api-key",
        host: new URL("https://posthog.example"),
        projectId,
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, respond))
    );

    const byKey = new Map(
      definitions.map((definition) => [definition.key, definition])
    );

    expect(byKey.get("http-exact")?.exactDistinctIds).toEqual([
      PostHogDistinctId.make("workspace-account:synthetic-http"),
    ]);
    expect(byKey.get("http-hidden-holdout")?.exactDistinctIds).toBeUndefined();
    expect(byKey.get("http-hidden-variant")?.exactDistinctIds).toBeUndefined();
    expect(byKey.get("http-hidden-negation")?.exactDistinctIds).toBeUndefined();
    expect(byKey.get("http-server-only-runtime")?.exactDistinctIds).toEqual([
      PostHogDistinctId.make("workspace-account:synthetic-http"),
    ]);
  });

  test("never includes raw distinct IDs in invalid-filter errors", async () => {
    const syntheticSecretId = "workspace-account:synthetic-do-not-leak-error";
    const error = await Effect.runPromise(
      listPostHogFeatureFlagDefinitions(projectId, () =>
        Effect.succeed({
          count: 1,
          results: [
            {
              key: "malformed-flag",
              active: true,
              filters: {
                groups: syntheticSecretId,
              },
            },
          ],
        })
      ).pipe(Effect.flip)
    );

    expect(error._tag).toBe("PostHogFeatureFlagError");
    expect(error.message).not.toContain(syntheticSecretId);
    expect(JSON.stringify(error)).not.toContain(syntheticSecretId);
  });
});

const expectNoUndefinedOwnProperties = (
  definition: PostHogFeatureFlagDefinition
) => {
  for (const [, value] of Object.entries(definition)) {
    expect(value).toBeDefined();
  }
};
