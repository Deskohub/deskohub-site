import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { PostHogProjectId } from "@deskohub/analytics-posthog/identifiers";
import { previewServiceOrigin } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  Cause,
  type Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Predicate,
  Redacted,
  References,
  Schema,
  Scope,
} from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { requestWithdrawnAccountAnonymisation } from "@/features/legal/backend/analytics-consent-preference";
import { PostHogPersonPrivacyConfig } from "@/shared/backend/config/posthog-person-privacy.config";
import { settleForwardedAnonymisation } from "@/shared/rpc/forwarded-person-anonymisation.server";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  conflictingAmbientConfig,
  openScopedSession,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const actionRequest = await mockWorkspaceActionRequest();
const workspaceLogs = captureWorkspaceLogs();

const { AnalyticsPersonAnonymisation } = await import(
  "./analytics-person-anonymisation"
);
const { anonymisePerson } = await import("./person-anonymisation.server");

const disposables: (() => Promise<void>)[] = [];

const openInstalledPreview = async () => {
  const world = frontendWorld(own);
  const fixture = await openScopedSession(world);
  disposables.push(async () => {
    await fixture.close();
    await world.dispose();
  });
  return {
    origin: originOf(own),
    session: fixture.session,
    close: fixture.close,
  };
};

const runInInstalledPreview = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}${path}`),
    run
  );
  if (pending === undefined) {
    throw new Error("Expected installed preview request scope to open");
  }
  return await pending;
};

const runInStalePreviewContinuation = async <A>(
  preview: Awaited<ReturnType<typeof openInstalledPreview>>,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const trigger = Promise.withResolvers<void>();
  let continuation: Promise<A> | undefined;
  await runInInstalledPreview(preview, path, async () => {
    continuation = trigger.promise.then(() => run());
  });
  trigger.resolve();
  if (continuation === undefined) {
    throw new Error("Expected stale preview continuation to be scheduled");
  }
  return await continuation;
};

const withPropertyLayerTrap = async <
  Target extends object,
  Key extends keyof Target,
  A,
>(
  target: Target,
  key: Key,
  label: string,
  run: (counts: {
    readonly reads: () => number;
    readonly builds: () => number;
  }) => Promise<A>
): Promise<A> => {
  const original = Object.getOwnPropertyDescriptor(target, key);
  let reads = 0;
  let builds = 0;
  const trapLayer = Layer.effectDiscard(
    Effect.sync(() => {
      builds += 1;
      throw new Error(`unexpected ${label} build`);
    })
  );
  void Object.defineProperty(target, key, {
    configurable: true,
    get: () => {
      reads += 1;
      return trapLayer;
    },
  });
  try {
    return await run({
      reads: () => reads,
      builds: () => builds,
    });
  } finally {
    if (original) {
      void Object.defineProperty(target, key, original);
    }
  }
};

const withOrdinaryDependencyTraps = async <A>(
  run: (traps: { readonly expectUntouched: () => void }) => Promise<A>
): Promise<A> =>
  withPropertyLayerTrap(
    AnalyticsPersonAnonymisation,
    "Default",
    "AnalyticsPersonAnonymisation.Default",
    (defaultTrap) =>
      withPropertyLayerTrap(
        PostHogPersonPrivacyConfig,
        "Default",
        "PostHogPersonPrivacyConfig.Default",
        (privacyConfigTrap) =>
          withPropertyLayerTrap(
            AnalyticsConsentLedger,
            "Live",
            "AnalyticsConsentLedger.Live",
            (ledgerTrap) =>
              withPropertyLayerTrap(
                WorkspaceDatabase,
                "Default",
                "WorkspaceDatabase.Default",
                (databaseTrap) =>
                  run({
                    expectUntouched: () => {
                      expect(defaultTrap.reads()).toBe(0);
                      expect(defaultTrap.builds()).toBe(0);
                      expect(privacyConfigTrap.reads()).toBe(0);
                      expect(privacyConfigTrap.builds()).toBe(0);
                      expect(ledgerTrap.reads()).toBe(0);
                      expect(ledgerTrap.builds()).toBe(0);
                      expect(databaseTrap.reads()).toBe(0);
                      expect(databaseTrap.builds()).toBe(0);
                    },
                  })
              )
          )
      )
  );

const withManualPreviewEnv = async <A>(run: () => Promise<A>): Promise<A> => {
  const previousVercelEnv = process.env.VERCEL_ENV;
  const previousApiOrigin = process.env.WORKSPACE_API_ORIGIN;
  process.env.VERCEL_ENV = "preview";
  process.env.WORKSPACE_API_ORIGIN = previewServiceOrigin("api");
  try {
    return await run();
  } finally {
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnv;
    if (previousApiOrigin === undefined)
      delete process.env.WORKSPACE_API_ORIGIN;
    else process.env.WORKSPACE_API_ORIGIN = previousApiOrigin;
  }
};

const flushAfterResponse = async () => {
  const scheduled = actionRequest.after.mock.calls.map(([callback]) =>
    Promise.resolve(callback())
  );
  await Promise.all(scheduled);
};

const makeRecordingLogger = () => {
  const entries: string[] = [];
  const layer = Logger.layer([
    Logger.make((options) => {
      entries.push(
        JSON.stringify({
          message: options.message,
          annotations: options.fiber.getRef(References.CurrentLogAnnotations),
        })
      );
    }),
  ]);
  return { entries, layer };
};

let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined;

beforeEach(() => {
  actionRequest.reset();
  workspaceLogs.reset();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        throw new Error("unexpected ambient fetch");
      },
      { preconnect: () => {} }
    )
  );
});

afterEach(async () => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
});

describe("installed preview PostHog person anonymisation isolation", () => {
  test.each(["deleted-account", "withdrawn-account"] as const)(
    "skips ordinary DB, privacy config, HTTP, and after-response for %s inside active, stale, and closed installed preview scopes",
    async (reason) => {
      const preview = await openInstalledPreview();
      const rawAccountId = "  synthetic-preview-account-1878  ";
      const expectedAccountId = customerAccountIdSchema.make(
        "synthetic-preview-account-1878"
      );

      await withOrdinaryDependencyTraps(async ({ expectUntouched }) => {
        await withPropertyLayerTrap(
          AnalyticsPersonAnonymisation,
          "Live",
          "AnalyticsPersonAnonymisation.Live",
          async (liveTrap) => {
            const active = await runInInstalledPreview(
              preview,
              "/api/customer/account/deletion",
              () =>
                Effect.runPromise(
                  anonymisePerson({ reason, accountId: rawAccountId }).pipe(
                    Effect.provide(conflictingAmbientConfig)
                  )
                )
            );
            expect(active).toBe(expectedAccountId);

            const stale = await runInStalePreviewContinuation(
              preview,
              "/api/customer/account/deletion",
              () =>
                Effect.runPromise(
                  anonymisePerson({ reason, accountId: rawAccountId }).pipe(
                    Effect.provide(conflictingAmbientConfig)
                  )
                )
            );
            expect(stale).toBe(expectedAccountId);

            const closed = await runInInstalledPreview(
              preview,
              "/api/customer/account/deletion",
              async () => {
                await preview.close();
                return await Effect.runPromise(
                  anonymisePerson({ reason, accountId: rawAccountId }).pipe(
                    Effect.provide(conflictingAmbientConfig)
                  )
                );
              }
            );
            expect(closed).toBe(expectedAccountId);

            expect(liveTrap.reads()).toBe(0);
            expect(liveTrap.builds()).toBe(0);
          }
        );

        expectUntouched();
      });

      expect(actionRequest.after).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(workspaceLogs.records()).toEqual([]);
    }
  );

  test("isolates direct AnalyticsPersonAnonymisation.Live callers for deletion and withdrawal in active, stale, and closed scopes", async () => {
    const preview = await openInstalledPreview();
    const accountId = customerAccountIdSchema.make(
      "synthetic-preview-direct-1878"
    );

    const exerciseDirectLive = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* AnalyticsPersonAnonymisation;
          yield* service.anonymiseDeletedAccount(accountId);
          yield* requestWithdrawnAccountAnonymisation(accountId);
        }).pipe(
          Effect.provide(
            Layer.merge(
              AnalyticsPersonAnonymisation.Live,
              conflictingAmbientConfig
            )
          )
        )
      );

    await withOrdinaryDependencyTraps(async ({ expectUntouched }) => {
      await runInInstalledPreview(
        preview,
        "/en-US/account/legal",
        exerciseDirectLive
      );

      await runInStalePreviewContinuation(
        preview,
        "/en-US/account/legal",
        exerciseDirectLive
      );

      await runInInstalledPreview(preview, "/en-US/account/legal", async () => {
        await preview.close();
        await exerciseDirectLive();
      });

      expectUntouched();
    });

    expect(actionRequest.after).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(workspaceLogs.records()).toEqual([]);
  });

  test.each([
    ["deleted-account", ""],
    ["withdrawn-account", "   "],
    ["deleted-account", "x".repeat(256)],
  ] as const)(
    "still validates incoming accountId (%s, %j) inside installed preview scopes",
    async (reason, invalidAccountId) => {
      const preview = await openInstalledPreview();

      await withOrdinaryDependencyTraps(async ({ expectUntouched }) => {
        const activeFailure = await runInInstalledPreview(
          preview,
          "/api/customer/account/deletion",
          () =>
            Effect.runPromise(
              Effect.flip(
                anonymisePerson({ reason, accountId: invalidAccountId })
              )
            )
        );
        expect(Schema.isSchemaError(activeFailure)).toBe(true);

        const staleFailure = await runInStalePreviewContinuation(
          preview,
          "/api/customer/account/deletion",
          () =>
            Effect.runPromise(
              Effect.flip(
                anonymisePerson({ reason, accountId: invalidAccountId })
              )
            )
        );
        expect(Schema.isSchemaError(staleFailure)).toBe(true);

        const closedFailure = await runInInstalledPreview(
          preview,
          "/api/customer/account/deletion",
          async () => {
            await preview.close();
            return await Effect.runPromise(
              Effect.flip(
                anonymisePerson({ reason, accountId: invalidAccountId })
              )
            );
          }
        );
        expect(Schema.isSchemaError(closedFailure)).toBe(true);

        const ordinaryFailure = await Effect.runPromise(
          Effect.flip(anonymisePerson({ reason, accountId: invalidAccountId }))
        );
        expect(Schema.isSchemaError(ordinaryFailure)).toBe(true);

        expectUntouched();
      });

      expect(actionRequest.after).not.toHaveBeenCalled();
    }
  );

  test("settleForwardedAnonymisation succeeds silently inside active, stale, and closed preview scopes without touching ordinary services", async () => {
    const preview = await openInstalledPreview();
    const logs = makeRecordingLogger();

    await withOrdinaryDependencyTraps(async ({ expectUntouched }) => {
      await runInInstalledPreview(
        preview,
        "/api/customer/account/deletion",
        () =>
          Effect.runPromise(
            settleForwardedAnonymisation(
              {
                reason: "deleted-account",
                accountId: "synthetic-forwarded-1878",
              },
              "deleted-account"
            ).pipe(
              Effect.provide(Layer.merge(conflictingAmbientConfig, logs.layer))
            )
          )
      );

      await runInStalePreviewContinuation(
        preview,
        "/api/customer/account/analytics-preference",
        () =>
          Effect.runPromise(
            settleForwardedAnonymisation(
              {
                reason: "withdrawn-account",
                accountId: "synthetic-forwarded-1878",
              },
              "withdrawn-account"
            ).pipe(
              Effect.provide(Layer.merge(conflictingAmbientConfig, logs.layer))
            )
          )
      );

      await runInInstalledPreview(
        preview,
        "/api/customer/account/analytics-preference",
        async () => {
          await preview.close();
          await Effect.runPromise(
            settleForwardedAnonymisation(
              {
                reason: "withdrawn-account",
                accountId: "synthetic-forwarded-1878",
              },
              "withdrawn-account"
            ).pipe(
              Effect.provide(Layer.merge(conflictingAmbientConfig, logs.layer))
            )
          );
        }
      );

      expectUntouched();
    });

    expect(actionRequest.after).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logs.entries).toEqual([]);
    expect(workspaceLogs.records()).toEqual([]);
  });

  test("preserves withdrawal defect absorption and interruption propagation outside installed preview scopes", async () => {
    const logs = makeRecordingLogger();

    const originalLive = Object.getOwnPropertyDescriptor(
      AnalyticsPersonAnonymisation,
      "Live"
    );
    try {
      void Object.defineProperty(AnalyticsPersonAnonymisation, "Live", {
        configurable: true,
        value: Layer.mock(AnalyticsPersonAnonymisation, {
          anonymiseWithdrawnAccount: () =>
            Effect.die(new Error("synthetic withdrawal failure")),
        }),
      });

      const returned = await Effect.runPromise(
        anonymisePerson({
          reason: "withdrawn-account",
          accountId: "synthetic-ordinary-absorbed",
        }).pipe(Effect.provide(logs.layer))
      );
      expect(returned).toBe(
        customerAccountIdSchema.make("synthetic-ordinary-absorbed")
      );
      expect(logs.entries).toHaveLength(1);
      expect(logs.entries[0]).toContain(
        "posthog_person_anonymisation_request_failed"
      );

      void Object.defineProperty(AnalyticsPersonAnonymisation, "Live", {
        configurable: true,
        value: Layer.mock(AnalyticsPersonAnonymisation, {
          anonymiseWithdrawnAccount: () => Effect.interrupt,
        }),
      });

      const exit = await Effect.runPromiseExit(
        anonymisePerson({
          reason: "withdrawn-account",
          accountId: "synthetic-ordinary-interrupted",
        }).pipe(Effect.provide(logs.layer))
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      }
    } finally {
      if (originalLive) {
        void Object.defineProperty(
          AnalyticsPersonAnonymisation,
          "Live",
          originalLive
        );
      }
    }
  });

  test("preserves ordinary deletion and withdrawal outside installed preview scopes including manual preview hosts and shared MemoMap", async () => {
    const postHogDistinctIds: string[] = [];
    let ledgerReads = 0;

    const decodeBulkDeleteBody = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({ distinct_ids: Schema.Array(Schema.String) })
      )
    );

    fetchSpy?.mockImplementation(
      Object.assign(
        async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (Predicate.isString(init?.body)) {
            const parsed = decodeBulkDeleteBody(init.body);
            postHogDistinctIds.push(...parsed.distinct_ids);
          } else if (init?.body instanceof Uint8Array) {
            const parsed = decodeBulkDeleteBody(
              new TextDecoder().decode(init.body)
            );
            postHogDistinctIds.push(...parsed.distinct_ids);
          }
          return Response.json(
            {
              persons_found: 1,
              persons_deleted: 1,
              persons_queued_for_deletion: 0,
              events_queued_for_deletion: false,
              recordings_queued_for_deletion: false,
            },
            { status: 202 }
          );
        },
        { preconnect: () => {} }
      )
    );

    const originalPrivacy = Object.getOwnPropertyDescriptor(
      PostHogPersonPrivacyConfig,
      "Default"
    );
    const originalLedger = Object.getOwnPropertyDescriptor(
      AnalyticsConsentLedger,
      "Live"
    );

    void Object.defineProperty(PostHogPersonPrivacyConfig, "Default", {
      configurable: true,
      value: Layer.succeed(PostHogPersonPrivacyConfig, {
        persons: Option.some({
          apiKey: Redacted.make("synthetic-person-key"),
          host: new URL("https://eu.posthog.test"),
          projectId: PostHogProjectId.make("1878"),
          attemptTimeout: Duration.seconds(5),
        }),
      }),
    });
    void Object.defineProperty(AnalyticsConsentLedger, "Live", {
      configurable: true,
      value: Layer.mock(AnalyticsConsentLedger, {
        currentDecision: () =>
          Effect.sync(() => {
            ledgerReads += 1;
            return Option.some({
              decision: "withdraw" as const,
              documentHash: "synthetic-doc-hash",
              locale: "en-US" as const,
              decidedAt: Temporal.Instant.from("2026-11-08T10:00:00Z"),
              source: "preference" as const,
            });
          }),
      }),
    });

    try {
      const preview = await openInstalledPreview();
      const memoMap = Layer.makeMemoMapUnsafe();

      const buildLiveWithMemoMap = async (
        run: (
          service: Context.Service.Shape<typeof AnalyticsPersonAnonymisation>
        ) => Effect.Effect<void>
      ) => {
        const scope = Scope.makeUnsafe();
        try {
          const context = await Effect.runPromise(
            Layer.buildWithMemoMap(
              AnalyticsPersonAnonymisation.Live,
              memoMap,
              scope
            )
          );
          await Effect.runPromise(
            Effect.flatMap(AnalyticsPersonAnonymisation, run).pipe(
              Effect.provide(context)
            )
          );
        } finally {
          await Effect.runPromise(Scope.close(scope, Exit.void));
        }
      };

      // 1. Ordinary deletion and withdrawal under manual preview env (outside installed scope).
      const deletedId = await withManualPreviewEnv(() =>
        Effect.runPromise(
          anonymisePerson({
            reason: "deleted-account",
            accountId: "  synthetic-ordinary-del  ",
          })
        )
      );
      expect(deletedId).toBe(
        customerAccountIdSchema.make("synthetic-ordinary-del")
      );

      const withdrawnId = await withManualPreviewEnv(() =>
        Effect.runPromise(
          anonymisePerson({
            reason: "withdrawn-account",
            accountId: "  synthetic-ordinary-wd-rpc  ",
          })
        )
      );
      expect(withdrawnId).toBe(
        customerAccountIdSchema.make("synthetic-ordinary-wd-rpc")
      );

      // 2. Installed preview under the SAME MemoMap stays isolated.
      await runInInstalledPreview(
        preview,
        "/api/customer/account/deletion",
        () =>
          buildLiveWithMemoMap((service) =>
            service.anonymiseDeletedAccount(
              customerAccountIdSchema.make("synthetic-preview-in-memo")
            )
          )
      );

      // 3. Ordinary withdrawal under the SAME MemoMap still runs normally.
      await buildLiveWithMemoMap((service) =>
        service.anonymiseWithdrawnAccount(
          customerAccountIdSchema.make("synthetic-ordinary-wd")
        )
      );

      await flushAfterResponse();

      expect(postHogDistinctIds).toEqual([
        "workspace-account:synthetic-ordinary-del",
        "workspace-account:synthetic-ordinary-wd-rpc",
        "workspace-account:synthetic-ordinary-wd",
      ]);
      expect(ledgerReads).toBe(2);
    } finally {
      if (originalPrivacy) {
        void Object.defineProperty(
          PostHogPersonPrivacyConfig,
          "Default",
          originalPrivacy
        );
      }
      if (originalLedger) {
        void Object.defineProperty(
          AnalyticsConsentLedger,
          "Live",
          originalLedger
        );
      }
    }
  });
});
