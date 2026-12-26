import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PostHogFeatureFlagError } from "@deskohub/analytics-posthog/feature-flags/codegen";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { testEmailAddress } from "@deskohub/test-email";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { readJsonFile } from "@/shared/testing/json-file.test-utils";
import { findReleaseFeatureFlagSnapshot } from "./production-build";
import type {
  PostHogCliInput,
  PostHogCliOperation,
  ReadPostHogCliJson,
} from "./sync-posthog-feature-flags";
import {
  applyReleaseFeatureFlagSnapshot,
  refreshPostHogFeatureFlagSnapshotForBuild,
  syncPostHogFeatureFlagsFromCli,
} from "./sync-posthog-feature-flags";

const projectId = PostHogProjectId.make("204184");
const workspaceProject = { id: 204184, name: "Deskohub Workspace" };
const accountsSummary = { id: 274447, key: "accounts" };
const accountsDefinition = {
  ...accountsSummary,
  active: true,
  filters: {},
};
const existingContract = "// contract from before this sync\n";

type CliFixtureResponse =
  | { readonly id: number; readonly name: string }
  | {
      readonly count: number;
      readonly results: readonly {
        readonly id?: number;
        readonly key?: string;
      }[];
    }
  | {
      readonly id: number;
      readonly key: string;
      readonly filters?: Readonly<Record<string, never>>;
      readonly active?: boolean;
      readonly archived?: boolean;
      readonly deleted?: boolean;
      readonly ensure_experience_continuity?: boolean | null;
    }
  | undefined;

type CliCall = {
  readonly operation: PostHogCliOperation;
  readonly input: PostHogCliInput[PostHogCliOperation];
};

const makeReader = (
  respond: (
    operation: PostHogCliOperation
  ) => Effect.Effect<unknown, PostHogFeatureFlagError>
) => {
  const calls: CliCall[] = [];
  const readCliJson: ReadPostHogCliJson = (operation, input) => {
    calls.push({ operation, input });
    return respond(operation);
  };

  return { calls, readCliJson };
};

const makeQueuedReader = ({
  project = workspaceProject,
  pages,
  definitions,
}: {
  readonly project?: CliFixtureResponse;
  readonly pages: readonly CliFixtureResponse[];
  readonly definitions: readonly CliFixtureResponse[];
}) => {
  let pageIndex = 0;
  let definitionIndex = 0;

  return makeReader((operation) => {
    switch (operation) {
      case "project-get":
        return Effect.succeed(project);
      case "feature-flag-get-all":
        return Effect.succeed(pages[pageIndex++]);
      case "feature-flag-get-definition":
        return Effect.succeed(definitions[definitionIndex++]);
    }
  });
};

const withTempOutput = async (run: (outputFile: string) => Promise<void>) => {
  const directory = mkdtempSync(join(tmpdir(), "deskohub-posthog-sync-"));
  const outputFile = join(directory, "contract.ts");

  try {
    await run(outputFile);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const snapshotFileFor = (outputFile: string) =>
  join(dirname(outputFile), "flag-snapshot.ts");

const runFailure = async (
  effect: Effect.Effect<unknown, PostHogFeatureFlagError>
) => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit)) {
    throw new Error("Expected the feature flag sync to fail.");
  }

  const failure = Cause.findErrorOption(exit.cause);
  if (Option.isNone(failure)) {
    throw new Error("Expected a typed feature flag sync failure.");
  }
  expect(failure.value).toBeInstanceOf(PostHogFeatureFlagError);
  return failure.value;
};

describe("Workspace PostHog feature flag CLI synchronization", () => {
  test("writes the boolean contract through the CLI without a management API key while accounts is active", async () => {
    const previousApiKey = process.env.POSTHOG_API_KEY;
    delete process.env.POSTHOG_API_KEY;

    try {
      await withTempOutput(async (outputFile) => {
        writeFileSync(outputFile, existingContract);
        const reader = makeQueuedReader({
          pages: [{ count: 1, results: [accountsSummary] }],
          definitions: [accountsDefinition],
        });

        const result = await Effect.runPromise(
          syncPostHogFeatureFlagsFromCli({
            outputFile,
            snapshotFile: snapshotFileFor(outputFile),
            projectId,
            readCliJson: reader.readCliJson,
          })
        );
        const contract = await Bun.file(outputFile).text();

        expect(result).toEqual({ flagCount: 1, status: "updated" });
        expect(contract).toContain('  "accounts": {');
        expect(await Bun.file(snapshotFileFor(outputFile)).text()).toContain(
          '"accounts": null'
        );
        expect(contract).toContain("readonly value: boolean;");
        expect(reader.calls).toEqual([
          { operation: "project-get", input: { id: projectId } },
          {
            operation: "feature-flag-get-all",
            input: { limit: 100, offset: 0 },
          },
          {
            operation: "feature-flag-get-definition",
            input: { id: 274447 },
          },
        ]);
      });
    } finally {
      if (previousApiKey === undefined) {
        delete process.env.POSTHOG_API_KEY;
      } else {
        process.env.POSTHOG_API_KEY = previousApiKey;
      }
    }
  });

  test("paginates every CLI flag before generating the contract", async () => {
    await withTempOutput(async (outputFile) => {
      const secondSummary = { id: 12, key: "calendar_sales" };
      const reader = makeQueuedReader({
        pages: [
          { count: 2, results: [accountsSummary] },
          { count: 2, results: [secondSummary] },
        ],
        definitions: [
          accountsDefinition,
          { ...secondSummary, active: false, filters: {} },
        ],
      });

      await Effect.runPromise(
        syncPostHogFeatureFlagsFromCli({
          outputFile,
          snapshotFile: snapshotFileFor(outputFile),
          projectId,
          readCliJson: reader.readCliJson,
        })
      );

      const contract = await Bun.file(outputFile).text();
      expect(contract).toContain('  "accounts": {');
      expect(contract).toContain('  "calendar_sales": {');
      expect(reader.calls).toEqual([
        { operation: "project-get", input: { id: projectId } },
        {
          operation: "feature-flag-get-all",
          input: { limit: 100, offset: 0 },
        },
        {
          operation: "feature-flag-get-all",
          input: { limit: 100, offset: 1 },
        },
        {
          operation: "feature-flag-get-definition",
          input: { id: 274447 },
        },
        {
          operation: "feature-flag-get-definition",
          input: { id: 12 },
        },
      ]);
      expect(
        reader.calls.every(({ operation }) =>
          [
            "project-get",
            "feature-flag-get-all",
            "feature-flag-get-definition",
          ].includes(operation)
        )
      ).toBe(true);
    });
  });

  test("syncs without requiring any flag to be present or in a rollout state", async () => {
    await withTempOutput(async (outputFile) => {
      const summary = { id: 12, key: "calendar_sales" };
      const reader = makeQueuedReader({
        pages: [{ count: 1, results: [summary] }],
        definitions: [{ ...summary, active: false, filters: {} }],
      });

      await Effect.runPromise(
        syncPostHogFeatureFlagsFromCli({
          outputFile,
          snapshotFile: snapshotFileFor(outputFile),
          projectId,
          readCliJson: reader.readCliJson,
        })
      );

      const contract = await Bun.file(outputFile).text();
      expect(contract).toContain('  "calendar_sales": {');
      expect(contract).not.toContain('"accounts"');
    });
  });

  const invalidCliFixtures: readonly {
    readonly name: string;
    readonly project: CliFixtureResponse;
    readonly pages: readonly CliFixtureResponse[];
    readonly definitions: readonly CliFixtureResponse[];
  }[] = [
    {
      name: "a different project",
      project: { id: 204185, name: "Another Project" },
      pages: [],
      definitions: [],
    },
    {
      name: "a different project with the Workspace project ID",
      project: { id: 204184, name: "Another Project" },
      pages: [],
      definitions: [],
    },
  ];

  for (const fixture of invalidCliFixtures) {
    test(`rejects ${fixture.name} without overwriting the contract`, async () => {
      await withTempOutput(async (outputFile) => {
        writeFileSync(outputFile, existingContract);
        const reader = makeQueuedReader(fixture);

        const error = await runFailure(
          syncPostHogFeatureFlagsFromCli({
            outputFile,
            snapshotFile: snapshotFileFor(outputFile),
            projectId,
            readCliJson: reader.readCliJson,
          })
        );

        expect(error.cause).toBeUndefined();
        expect(await Bun.file(outputFile).text()).toBe(existingContract);
        expect(
          await Bun.file(snapshotFileFor(outputFile)).exists()
        ).toBeFalse();
      });
    });
  }

  test("rejects malformed CLI data without retaining its payload", async () => {
    await withTempOutput(async (outputFile) => {
      writeFileSync(outputFile, existingContract);
      const reader = makeQueuedReader({
        pages: [{ count: 1, results: [{ id: 274447 }] }],
        definitions: [],
      });

      const error = await runFailure(
        syncPostHogFeatureFlagsFromCli({
          outputFile,
          snapshotFile: snapshotFileFor(outputFile),
          projectId,
          readCliJson: reader.readCliJson,
        })
      );

      expect(error.cause).toBeUndefined();
      expect(await Bun.file(outputFile).text()).toBe(existingContract);
    });
  });

  test("rejects a failed CLI operation without overwriting the contract", async () => {
    await withTempOutput(async (outputFile) => {
      writeFileSync(outputFile, existingContract);
      const reader = makeReader((operation) =>
        operation === "feature-flag-get-all"
          ? Effect.fail(
              new PostHogFeatureFlagError({ message: "synthetic CLI failure" })
            )
          : Effect.succeed(workspaceProject)
      );

      const error = await runFailure(
        syncPostHogFeatureFlagsFromCli({
          outputFile,
          snapshotFile: snapshotFileFor(outputFile),
          projectId,
          readCliJson: reader.readCliJson,
        })
      );

      expect(error.cause).toBeUndefined();
      expect(await Bun.file(outputFile).text()).toBe(existingContract);
    });
  });
});

const flagEditor = {
  id: 1,
  uuid: "00000000-0000-4000-8000-000000000001",
  email: testEmailAddress("synthetic"),
  hedgehog_config: null,
};

/** A management API definition with the given release groups. */
const flagResponse = (
  id: number,
  key: string,
  groups: readonly object[],
  active = true
) => ({
  id,
  key,
  filters: { groups },
  active,
  archived: false,
  deleted: false,
  created_by: flagEditor,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  last_called_at: null,
  last_modified_by: flagEditor,
  ensure_experience_continuity: false,
  experiment_set: [],
  experiment_set_metadata: [],
  surveys: null,
  features: [],
  can_edit: true,
  usage_dashboard: 0,
  user_access_level: null,
  status: "ACTIVE",
  is_used_in_replay_settings: false,
  is_eligible_for_experiment: false,
});

describe("Workspace PostHog feature flag snapshot refresh during the build", () => {
  const committedSnapshot = "// snapshot committed with the contract\n";
  const buildEnvironment = {
    POSTHOG_API_HOST: "https://posthog.example",
    POSTHOG_API_KEY: "synthetic-api-key",
    POSTHOG_PROJECT_ID: "204184",
    VERCEL: "1",
  };

  const refresh = (
    snapshotFile: string,
    environment: Readonly<Record<string, string | undefined>>,
    respond: () => Response,
    keys: readonly string[] = ["accounts"]
  ) =>
    Effect.runPromise(
      refreshPostHogFeatureFlagSnapshotForBuild({
        environment,
        keys,
        snapshotFile,
      }).pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          Object.assign(async () => respond(), {
            preconnect: globalThis.fetch.preconnect,
          })
        )
      )
    );

  test("keeps the committed snapshot when PostHog refuses the list", async () => {
    await withTempOutput(async (outputFile) => {
      const snapshotFile = snapshotFileFor(outputFile);
      writeFileSync(snapshotFile, committedSnapshot);

      await refresh(
        snapshotFile,
        buildEnvironment,
        () => new Response(null, { status: 429 })
      );

      expect(await Bun.file(snapshotFile).text()).toBe(committedSnapshot);
    });
  });

  test("keeps the committed snapshot outside Vercel or without the management key", async () => {
    await withTempOutput(async (outputFile) => {
      const snapshotFile = snapshotFileFor(outputFile);
      writeFileSync(snapshotFile, committedSnapshot);
      const unexpectedRequest = () => {
        throw new Error("The refresh must not call PostHog.");
      };

      await refresh(
        snapshotFile,
        { ...buildEnvironment, VERCEL: undefined },
        unexpectedRequest
      );
      await refresh(
        snapshotFile,
        { ...buildEnvironment, POSTHOG_API_KEY: undefined },
        unexpectedRequest
      );

      expect(await Bun.file(snapshotFile).text()).toBe(committedSnapshot);
    });
  });

  describe("hands the snapshot to the backend release", () => {
    const definitions = {
      count: 3,
      next: null,
      previous: null,
      results: [
        flagResponse(1, "accounts", [{ properties: [] }]),
        flagResponse(2, "visitors", [
          { properties: [], rollout_percentage: 50 },
        ]),
        flagResponse(3, "withheld", [{ properties: [] }], false),
      ],
    };
    const keys = ["accounts", "visitors", "withheld"];
    const committed = {
      generatedAt: "2026-12-01T08:00:00.000Z",
      constantValues: { accounts: false, visitors: false, withheld: false },
    };

    /** What a release logs while `run` works. */
    const logged = async (run: () => Promise<unknown>) => {
      const log = spyOn(console, "log").mockImplementation(() => undefined);
      try {
        await run();
        return log.mock.calls.map(([line]) => String(line));
      } finally {
        log.mockRestore();
      }
    };

    /** The GitHub annotations the backend release shows. */
    const apply = async (
      snapshotFile: string,
      handedOver: string | undefined
    ) => {
      const lines = await logged(() =>
        Effect.runPromise(
          applyReleaseFeatureFlagSnapshot({
            committed,
            handedOver,
            keys,
            snapshotFile,
          })
        )
      );
      return lines.filter((line) => line.startsWith("::"));
    };

    test("the image gets the switches the website build read", async () => {
      await withTempOutput(async (outputFile) => {
        const websiteFile = snapshotFileFor(outputFile);
        const backendFile = join(dirname(outputFile), "backend-snapshot.ts");
        writeFileSync(backendFile, committedSnapshot);

        const buildLog = await logged(() =>
          refresh(
            websiteFile,
            {
              ...buildEnvironment,
              POSTHOG_FEATURE_FLAG_OVERRIDES: '{"withheld":true}',
            },
            () => Response.json(definitions),
            keys
          )
        );
        // Vercel and Turbo prefix every line; other tasks log in between.
        const vercelOutput = [
          "Building…",
          ...buildLog.map(
            (line) => `deskohub-workspace:feature-flags:snapshot: ${line}\r`
          ),
          "deskohub-workspace:build:compile: done",
        ].join("\n");
        const warnings = await apply(
          backendFile,
          findReleaseFeatureFlagSnapshot(vercelOutput)
        );

        expect(warnings).toEqual([]);
        expect(await import(backendFile)).toHaveProperty(
          "postHogFeatureFlagSnapshot.constantValues",
          { accounts: true, visitors: null, withheld: false }
        );
        expect(await Bun.file(backendFile).text()).toBe(
          await Bun.file(websiteFile).text()
        );
      });
    });

    test("a website build that could not read PostHog hands over nothing", async () => {
      await withTempOutput(async (outputFile) => {
        const buildLog = await logged(() =>
          refresh(
            snapshotFileFor(outputFile),
            buildEnvironment,
            () => new Response(null, { status: 503 })
          )
        );
        expect(
          findReleaseFeatureFlagSnapshot(buildLog.join("\n"))
        ).toBeUndefined();
      });
    });

    for (const [name, handedOver] of [
      ["nothing", undefined],
      ["an empty value", ""],
      ["a cut-off line", '{"generatedAt":"2026-12-24T08:00:00.000Z","consta'],
      [
        "an unknown read time",
        JSON.stringify({ ...committed, generatedAt: "yesterday" }),
      ],
      [
        "an incomplete set of switches",
        JSON.stringify({ ...committed, constantValues: { accounts: true } }),
      ],
    ] as const) {
      test(`keeps the committed snapshot and warns when handed ${name}`, async () => {
        await withTempOutput(async (outputFile) => {
          const snapshotFile = snapshotFileFor(outputFile);
          writeFileSync(snapshotFile, committedSnapshot);

          const warnings = await apply(snapshotFile, handedOver);

          expect(await Bun.file(snapshotFile).text()).toBe(committedSnapshot);
          expect(warnings).toHaveLength(1);
          expect(warnings[0]).toStartWith("::warning ");
          // The committed snapshot's read time and its last useful moment.
          expect(warnings[0]).toContain("2026-12-01T08:00:00.000Z");
          expect(warnings[0]).toContain("2026-12-08T08:00:00.000Z");
        });
      });
    }
  });

  test("runs before the Vercel build compiles the Workspace", () => {
    const workspaceTurbo = readJsonFile(
      Schema.Struct({
        tasks: Schema.Record(
          Schema.String,
          Schema.Struct({
            dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
          })
        ),
      }),
      resolve(import.meta.dir, "../turbo.json")
    );
    const workspacePackage = readJsonFile(
      Schema.Struct({
        scripts: Schema.Record(Schema.String, Schema.String),
      }),
      resolve(import.meta.dir, "../package.json")
    );

    expect(workspaceTurbo.tasks["build:compile"]?.dependsOn).toContain(
      "feature-flags:snapshot"
    );
    expect(workspacePackage.scripts["feature-flags:snapshot"]).toBe(
      "bun scripts/sync-posthog-feature-flags.ts --build"
    );
  });
});
