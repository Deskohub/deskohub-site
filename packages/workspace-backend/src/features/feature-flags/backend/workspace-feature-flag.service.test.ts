import { describe, expect, test } from "bun:test";
import { Effect, Exit, Option } from "effect";
import {
  registerWorkspaceFeatureFlagSources,
  type WorkspaceFeatureFlagConstancy,
  WorkspaceFeatureFlagService,
  type WorkspaceFeatureFlagSources,
  WorkspaceFeatureFlagSourcesLoader,
} from "./workspace-feature-flag.service";

const sourcesWith = (
  overrides: Partial<WorkspaceFeatureFlagSources> = {},
  requestValue = false
): WorkspaceFeatureFlagSources => ({
  globalValues: () => Promise.resolve(undefined),
  globalValue: () => Promise.resolve(undefined),
  constancy: () =>
    Promise.resolve<WorkspaceFeatureFlagConstancy>({ kind: "per-request" }),
  liveConstantValue: () => Effect.succeed(Option.none()),
  makeRequestFlags: () => ({
    evaluate: () => Effect.succeed({ getFlag: () => undefined }),
    isEnabled: () => Effect.succeed(requestValue),
  }),
  ...overrides,
});

const runWith = <A, E>(
  sources: WorkspaceFeatureFlagSources,
  effect: Effect.Effect<A, E, WorkspaceFeatureFlagService>
) =>
  Effect.runPromiseExit(
    effect.pipe(
      Effect.provide(WorkspaceFeatureFlagService.Default),
      Effect.provideService(WorkspaceFeatureFlagSourcesLoader, () =>
        Promise.resolve(sources)
      )
    )
  );

const isEnabled = WorkspaceFeatureFlagService.pipe(
  Effect.flatMap((flags) => flags.isEnabled("office_page"))
);
const decision = WorkspaceFeatureFlagService.pipe(
  Effect.flatMap((flags) => flags.decision("office_page"))
);
const constantValue = WorkspaceFeatureFlagService.pipe(
  Effect.flatMap((flags) => flags.constantValue("office_page"))
);

describe("WorkspaceFeatureFlagService", () => {
  // Runs first: nothing has registered sources yet.
  test("dies when no sources are injected or registered", async () => {
    const exit = await Effect.runPromiseExit(
      isEnabled.pipe(Effect.provide(WorkspaceFeatureFlagService.Default))
    );
    expect(Exit.hasDies(exit)).toBe(true);
  });

  test("reads the injected sources' global value before the request", async () => {
    const exit = await runWith(
      sourcesWith({ globalValue: () => Promise.resolve(true) }),
      isEnabled
    );
    expect(exit).toEqual(Exit.succeed(true));
  });

  test("forwards the requested keys only when a global answer is unavailable", async () => {
    const requested: (readonly string[] | undefined)[] = [];
    const read = WorkspaceFeatureFlagService.pipe(
      Effect.flatMap((flags) =>
        flags.evaluateFlags({ flagKeys: ["saved_payment_methods"] })
      ),
      Effect.map((flags) => flags.getFlag("saved_payment_methods"))
    );
    const evaluate = (constant: boolean | undefined) =>
      runWith(
        sourcesWith({
          globalValues: () =>
            Promise.resolve(
              constant === undefined
                ? undefined
                : { saved_payment_methods: constant }
            ),
          makeRequestFlags: () => ({
            evaluate: (keys) => {
              requested.push(keys);
              // A quota-limited remote answer has no flag values.
              return Effect.succeed({ getFlag: () => undefined });
            },
            isEnabled: () => Effect.die("unexpected individual evaluation"),
          }),
        }),
        read
      );
    expect(await evaluate(false)).toEqual(Exit.succeed(false));
    expect(requested).toEqual([]);
    expect(await evaluate(undefined)).toEqual(Exit.succeed(undefined));
    expect(requested).toEqual([["saved_payment_methods"]]);
  });

  test("falls back to the request's evaluation", async () => {
    expect(await runWith(sourcesWith({}, true), isEnabled)).toEqual(
      Exit.succeed(true)
    );
  });

  test("decides constant and per-request flags", async () => {
    expect(
      await runWith(
        sourcesWith({
          constancy: () => Promise.resolve({ kind: "constant", value: true }),
        }),
        decision
      )
    ).toEqual(Exit.succeed(true));
    expect(await runWith(sourcesWith({}, true), decision)).toEqual(
      Exit.succeed(true)
    );
    expect(await runWith(sourcesWith(), constantValue)).toEqual(
      Exit.succeed(Option.none())
    );
  });

  test("fails an unclassified flag's decision without the request", async () => {
    const exit = await runWith(
      sourcesWith({
        constancy: () => Promise.resolve({ kind: "unclassified" }),
        makeRequestFlags: () => ({
          evaluate: () => Effect.die("must not read the request"),
          isEnabled: () => Effect.die("must not read the request"),
        }),
      }),
      decision
    );
    expect(Exit.isFailure(exit) && !Exit.hasDies(exit)).toBe(true);
  });

  test("defaults to the registered sources", async () => {
    registerWorkspaceFeatureFlagSources(() =>
      Promise.resolve(sourcesWith({ globalValue: () => Promise.resolve(true) }))
    );
    const exit = await Effect.runPromiseExit(
      isEnabled.pipe(Effect.provide(WorkspaceFeatureFlagService.Default))
    );
    expect(exit).toEqual(Exit.succeed(true));
  });
});
