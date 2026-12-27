import { describe, expect, spyOn, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { ConfigProvider, Effect, Exit, Layer, Option } from "effect";
import {
  makeStandaloneFeatureFlagSources,
  standaloneFeatureFlagSources as processStandaloneFeatureFlagSources,
  StandaloneFeatureFlagSourcesLayer,
} from "./standalone-feature-flag-sources";
import {
  WorkspaceFeatureFlagService,
  WorkspaceFeatureFlagSourcesLoader,
} from "./workspace-feature-flag.service";

// The sources read configuration as a worker's would: a preview without
// PostHog management settings, with one override.
const configuredFeatureFlagSources = makeStandaloneFeatureFlagSources(
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          discount_codes: true,
        }),
        VERCEL_ENV: "preview",
      },
    })
  )
);
const ConfiguredFeatureFlagSourcesLayer = Layer.succeed(
  WorkspaceFeatureFlagSourcesLoader,
  () => Promise.resolve(configuredFeatureFlagSources)
);

describe("standalone feature flag sources", () => {
  test("classify overrides as constant and other flags per request", async () => {
    expect(
      await configuredFeatureFlagSources.constancy("discount_codes")
    ).toEqual({ kind: "constant", value: true });
    expect(await configuredFeatureFlagSources.constancy("office_page")).toEqual(
      {
        kind: "per-request",
      }
    );
    expect(
      await configuredFeatureFlagSources.globalValues(["discount_codes"])
    ).toEqual({ discount_codes: true });
  });

  test("read a live constant from overrides, and none outside production", async () => {
    const read = (key: "discount_codes" | "office_page") =>
      Effect.runPromise(configuredFeatureFlagSources.liveConstantValue(key));
    expect(await read("discount_codes")).toEqual(Option.some(true));
    expect(await read("office_page")).toEqual(Option.none());
  });

  test("serve the flag service without Next.js", async () => {
    const exit = await Effect.flatMap(WorkspaceFeatureFlagService, (flags) =>
      flags.isEnabled("discount_codes")
    ).pipe(
      Effect.provide(
        WorkspaceFeatureFlagService.Default.pipe(
          Layer.provide(ConfiguredFeatureFlagSourcesLayer)
        )
      ),
      Effect.runPromiseExit
    );
    expect(exit).toEqual(Exit.succeed(true));
  });

  test("ordinary layer shares the process singleton across separate builds", async () => {
    const loadSources = () =>
      Effect.runPromise(
        WorkspaceFeatureFlagSourcesLoader.pipe(
          Effect.flatMap((load) => Effect.promise(load)),
          Effect.provide(StandaloneFeatureFlagSourcesLayer)
        )
      );

    const [first, second] = await Promise.all([loadSources(), loadSources()]);
    expect(first).toBe(processStandaloneFeatureFlagSources);
    expect(second).toBe(processStandaloneFeatureFlagSources);
  });

  test("separate configured sources do not share last-known management classifications", async () => {
    const hostA = "https://posthog-host-a.invalid";
    const hostB = "https://posthog-host-b.invalid";
    const author = {
      id: 1,
      uuid: "00000000-0000-4000-8000-000000000001",
      email: testEmailAddress("flag-definitions"),
      hedgehog_config: null,
    };
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.startsWith(hostA)) {
            return Response.json({
              count: 1,
              results: [
                {
                  id: 1,
                  key: "office_page",
                  active: true,
                  archived: false,
                  deleted: false,
                  created_by: author,
                  created_at: "2026-01-01T00:00:00Z",
                  updated_at: "2026-01-01T00:00:00Z",
                  last_called_at: null,
                  last_modified_by: author,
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
                  filters: {
                    aggregation_group_type_index: null,
                    groups: [{ properties: [], rollout_percentage: 100 }],
                    multivariate: null,
                    payloads: {},
                  },
                },
              ],
            });
          }
          return new Response("unavailable", { status: 503 });
        },
        { preconnect: globalThis.fetch.preconnect }
      )
    );

    try {
      const sourcesA = makeStandaloneFeatureFlagSources(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            POSTHOG_API_HOST: hostA,
            POSTHOG_API_KEY: "synthetic-placeholder-a",
            POSTHOG_PROJECT_ID: "1001",
            WORKSPACE_DEPLOYMENT_STAGE: "preview",
          })
        )
      );
      const sourcesB = makeStandaloneFeatureFlagSources(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            POSTHOG_API_HOST: hostB,
            POSTHOG_API_KEY: "synthetic-placeholder-b",
            POSTHOG_PROJECT_ID: "1002",
            WORKSPACE_DEPLOYMENT_STAGE: "preview",
          })
        )
      );

      expect(await sourcesA.constancy("office_page")).toEqual({
        kind: "constant",
        value: true,
      });
      // Host B failed its fetch; it must never inherit Host A's last-known value.
      expect(await sourcesB.constancy("office_page")).not.toEqual({
        kind: "constant",
        value: true,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
