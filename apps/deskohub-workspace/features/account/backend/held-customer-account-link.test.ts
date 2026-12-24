import { describe, expect, test } from "bun:test";
import { DotyposUncertain } from "@deskohub/dotypos";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect } from "effect";
import { SqlError } from "effect/sql";
import { customerAccountIdSchema } from "../customer-account";
import { CustomerAccountSections } from "./customer-account-sections";
import {
  sectionAccountId as accountId,
  type CustomerAccountSectionsFixture,
  makeCustomerAccountSections,
  sectionAccountEmail as verifiedEmail,
} from "./customer-account-sections.test-utils";
import type { CustomerAccountSession } from "./customer-authentication.service";
import { testSessionProfile } from "./customer-authentication.test-utils";
import {
  type HeldCustomerAccountLinkSteps,
  resolveHeldCustomerAccountLink,
} from "./held-customer-account-link";

/** The held steps and the section they run in. */
type HeldResolution = HeldCustomerAccountLinkSteps & {
  readonly withActiveAccount: CustomerAccountSections["Service"]["withActiveAccount"];
};

const otherAccountId = customerAccountIdSchema.make("auth-user-2");

const session = (
  overrides: Partial<CustomerAccountSession> = {}
): CustomerAccountSession => ({
  accountId,
  email: verifiedEmail,
  deletionRequested: false,
  ...testSessionProfile,
  ...overrides,
});

const makeDependencies = (
  overrides: {
    readonly session?: CustomerAccountSession | null;
    /** What the section rechecks under the lock; the pre-lock session by default. */
    readonly held?: CustomerAccountSectionsFixture;
    readonly link?: string | null;
    readonly matches?: ReturnType<typeof matches>;
    readonly claimResult?: "linked" | "claimed";
    readonly claimCustomerId?: string;
    readonly reactivation?: "succeeds" | "fails";
  } & Partial<HeldResolution> = {}
) => {
  const initial =
    overrides.session !== undefined ? overrides.session : session();
  // The section records its lock and recheck events into the same list, so
  // the resolution steps' order relative to the lock is observable.
  const sections = makeCustomerAccountSections(
    overrides.held ?? { session: initial }
  );
  const calls = sections.events;
  const { withActiveAccount, withCustomerEmail } = Effect.runSync(
    Effect.service(CustomerAccountSections).pipe(Effect.provide(sections.layer))
  );
  const dependencies: HeldResolution = {
    findLink: () => {
      calls.push("find-link");
      return Effect.succeed(overrides.link ?? null);
    },
    isReviewAccount: () => Effect.succeed(false),
    classify: () => {
      calls.push("classify");
      return Effect.succeed(overrides.matches ?? { kind: "not-found" });
    },
    pending: () => Effect.succeed(null),
    reserve: () => Effect.succeed(true),
    hasPendingProvisioning: () => Effect.succeed(false),
    claimLink: (_accountId, customerId) => {
      calls.push("claim");
      const claimResult = overrides.claimResult ?? "linked";
      return Effect.succeed(
        claimResult === "linked"
          ? ({
              kind: "linked",
              customerId: overrides.claimCustomerId ?? customerId,
            } as const)
          : ({ kind: "claimed" } as const)
      );
    },
    reactivate: () => {
      calls.push("reactivate");
      return overrides.reactivation === "fails"
        ? Effect.fail(
            new DotyposUncertain({
              operation: "reactivateCustomer",
              reason: "transport",
            })
          )
        : Effect.succeed(undefined);
    },
    settlePending: (_email, { customerId }) => {
      calls.push("settle-pending");
      return Effect.succeed({ customerId: customerId ?? "", active: false });
    },
    cancelPending: () => {
      calls.push("cancel-pending");
      return Effect.void;
    },
    withActiveAccount,
    withCustomerEmail,
    ...overrides,
  };
  return { dependencies, calls };
};

const sqlFailure = () =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause: new Error("synthetic connection refused"),
      message: "synthetic connection refused",
      operation: "connect",
    }),
  });

const linkQueryFailure = () =>
  new EffectDrizzleQueryError({
    query: "select 1",
    params: [],
    cause: Cause.fail(sqlFailure()),
  });

const expectUnavailable = (
  outcome: Awaited<ReturnType<typeof runResolution>>,
  code: string
) => {
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag === "Failure") {
    const error = outcome.failure;
    expect(error.reason).toBe("unavailable");
    expect(error.cause?.code).toBe(code);
    expect(JSON.stringify(error)).not.toContain("synthetic");
  }
};

const matches = (
  result:
    | {
        readonly kind: "not-found";
      }
    | {
        readonly kind: "ambiguous";
      }
    | {
        readonly kind: "unusable";
      }
    | {
        readonly kind: "matched";
        readonly state: "active" | "expired";
        readonly customerId: string;
      }
) => result;

/** The held steps in the account's section, with the session recheck. */
const runResolution = (dependencies: HeldResolution) =>
  Effect.runPromise(
    dependencies
      .withActiveAccount(
        accountId,
        resolveHeldCustomerAccountLink(dependencies),
        { recheck: "session" }
      )
      .pipe(
        Effect.map((resolution) => resolution.account),
        Effect.result
      )
  );

const expectAccessError = async (
  outcome: Awaited<ReturnType<typeof runResolution>>,
  reason: string,
  linkReason?: string
) => {
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag === "Failure") {
    const error = outcome.failure;
    expect(error.reason).toBe(reason);
    expect(error.linkReason).toBe(linkReason);
  }
};

describe("resolveHeldCustomerAccountLink in the account section", () => {
  test("reserves an expired customer before reactivation and refuses a competing claim", async () => {
    const { dependencies, calls } = makeDependencies({
      matches: { kind: "matched", state: "expired", customerId: "60111" },
      reserve: () => Effect.succeed(false),
    });
    await expectAccessError(
      await runResolution(dependencies),
      "link-required",
      "claimed"
    );
    expect(calls).not.toContain("reactivate");
    expect(calls).not.toContain("claim");
  });

  test("a lost create cannot fall through to another POST or adopt an unrelated match", async () => {
    for (const match of [
      { kind: "not-found" },
      { kind: "matched", state: "active", customerId: "60111" },
      { kind: "matched", state: "expired", customerId: "60111" },
    ] as const) {
      const { dependencies, calls } = makeDependencies({
        pending: () =>
          Effect.succeed({ id: crypto.randomUUID(), customerId: null }),
        matches: match,
      });
      await expectAccessError(await runResolution(dependencies), "unavailable");
      expect(calls).not.toContain("reactivate");
      expect(calls).not.toContain("claim");
    }
  });

  test("only the intent owner can recover a marked active customer after a lost response", async () => {
    const id = crypto.randomUUID();
    const customerId = "60111";
    const classify: HeldResolution["classify"] = () =>
      Effect.succeed({
        kind: "matched",
        state: "active",
        customerId,
        provisioningIds: [id],
      });
    const other = makeDependencies({
      classify,
      hasPendingProvisioning: () => Effect.succeed(true),
    });
    await expectAccessError(
      await runResolution(other.dependencies),
      "link-required",
      "claimed"
    );
    expect(other.calls).not.toContain("claim");
    const { dependencies, calls } = makeDependencies({
      classify,
      pending: () => Effect.succeed({ id, customerId: null }),
      reserve: (_, intent) => {
        expect(intent).toEqual({ id, customerId });
        calls.push("reserve");
        return Effect.succeed(true);
      },
      claimLink: (_, target, referral, proof) => {
        expect(proof).toBe(id);
        expect(referral).toBeUndefined();
        calls.push("claim");
        return Effect.succeed({
          kind: "linked",
          customerId: target,
          created: true,
        });
      },
    });
    expect((await runResolution(dependencies))._tag).toBe("Success");
    expect(
      calls.filter((step) => ["reserve", "claim", "reactivate"].includes(step))
    ).toEqual(["reserve", "claim"]);
  });

  test("a current customer replaces a reserved one only once that one can't come back", async () => {
    const reserved = { id: crypto.randomUUID(), customerId: "60111" };
    const makeSuperseded = (active: boolean) => {
      const built = makeDependencies({
        pending: () => Effect.succeed(reserved),
        matches: { kind: "matched", state: "active", customerId: "60222" },
        settlePending: (email, intent) => {
          expect([email, intent]).toEqual([verifiedEmail, reserved]);
          return Effect.succeed({ customerId: "60111", active });
        },
        cancelPending: (_accountId, intent) => {
          expect(intent).toEqual(reserved);
          built.calls.push("cancel-pending");
          return Effect.void;
        },
      });
      return built;
    };

    const settled = makeSuperseded(false);
    expect(await runResolution(settled.dependencies)).toMatchObject({
      _tag: "Success",
      success: { dotyposCustomerId: "60222" },
    });
    expect(settled.calls).toContain("cancel-pending");
    expect(settled.calls).not.toContain("reactivate");

    const cameBack = makeSuperseded(true);
    await expectAccessError(
      await runResolution(cameBack.dependencies),
      "unavailable"
    );
    expect(cameBack.calls).not.toContain("cancel-pending");
    expect(cameBack.calls).not.toContain("claim");
  });

  test("returns the durable link without touching the provider", async () => {
    const { dependencies, calls } = makeDependencies({ link: "60111" });

    const outcome = await runResolution(dependencies);

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.success).toEqual({
        accountId,
        dotyposCustomerId: "60111",
      });
    }
    expect(calls).toEqual([
      "account-lock-acquired",
      "account-session",
      "account-activity",
      "find-link",
      "account-lock-released",
    ]);
  });

  test("links a unique active exact-email profile", async () => {
    const { dependencies, calls } = makeDependencies({
      matches: matches({
        kind: "matched",
        state: "active",
        customerId: "60111",
      }),
    });

    const outcome = await runResolution(dependencies);

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.success.dotyposCustomerId).toBe("60111");
    }
    expect(calls).toEqual([
      "account-lock-acquired",
      "account-session",
      "account-activity",
      "find-link",
      "classify",
      "claim",
      "account-lock-released",
    ]);
  });

  test("reactivates a unique expired profile before claiming the link", async () => {
    const { dependencies, calls } = makeDependencies({
      matches: matches({
        kind: "matched",
        state: "expired",
        customerId: "60222",
      }),
    });

    const outcome = await runResolution(dependencies);

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.success.dotyposCustomerId).toBe("60222");
    }
    expect(calls.indexOf("reactivate")).toBeLessThan(calls.indexOf("claim"));
  });

  test("keeps an expired profile unclaimed when reactivation fails", async () => {
    const failedAttempt = makeDependencies({
      matches: matches({
        kind: "matched",
        state: "expired",
        customerId: "60222",
      }),
      reactivation: "fails",
    });

    const failedOutcome = await runResolution(failedAttempt.dependencies);

    await expectAccessError(failedOutcome, "unavailable");
    expect(failedAttempt.calls).not.toContain("claim");
  });

  test("returns the linked customer the claim confirmed, not another match", async () => {
    const { dependencies } = makeDependencies({
      matches: matches({
        kind: "matched",
        state: "active",
        customerId: "60111",
      }),
      claimCustomerId: "60333",
    });

    const outcome = await runResolution(dependencies);

    expect(outcome._tag).toBe("Success");
    if (outcome._tag === "Success") {
      expect(outcome.success.dotyposCustomerId).toBe("60333");
    }
  });

  test("returns the common support state for a deleted or unusable profile without claiming or reactivating", async () => {
    const { dependencies, calls } = makeDependencies({
      matches: matches({ kind: "unusable" }),
    });

    const outcome = await runResolution(dependencies);

    await expectAccessError(outcome, "link-required", "unusable");
    expect(calls).toEqual([
      "account-lock-acquired",
      "account-session",
      "account-activity",
      "find-link",
      "classify",
      "account-lock-released",
    ]);
  });

  test("rejects an already claimed profile", async () => {
    const { dependencies } = makeDependencies({
      matches: matches({
        kind: "matched",
        state: "active",
        customerId: "60111",
      }),
      claimResult: "claimed",
    });

    const outcome = await runResolution(dependencies);

    await expectAccessError(outcome, "link-required", "claimed");
  });

  test("rereads authority inside the lock and rejects a switched account", async () => {
    const { dependencies, calls } = makeDependencies({
      held: { session: { accountId: otherAccountId } },
    });

    const outcome = await runResolution(dependencies);

    await expectAccessError(outcome, "unauthenticated");
    expect(calls).toEqual([
      "account-lock-acquired",
      "account-session",
      "account-lock-released",
    ]);
  });

  test("rereads the deletion marker inside the lock", async () => {
    const { dependencies, calls } = makeDependencies({
      held: { session: {}, activityState: "deletion-requested" },
    });

    const outcome = await runResolution(dependencies);

    await expectAccessError(outcome, "link-required", "deletion-requested");
    expect(calls).toEqual([
      "account-lock-acquired",
      "account-session",
      "account-activity",
      "account-lock-released",
    ]);
  });

  test("rejects an account whose row is gone by the time the lock is held", async () => {
    const { dependencies, calls } = makeDependencies({
      held: { session: {}, activityState: "missing" },
    });

    const outcome = await runResolution(dependencies);

    await expectAccessError(outcome, "unauthenticated");
    expect(calls).not.toContain("find-link");
  });

  test("reports a failed link read as the fixed link-read unavailability", async () => {
    const { dependencies } = makeDependencies({
      findLink: () => Effect.fail(linkQueryFailure()),
    });

    expectUnavailable(await runResolution(dependencies), "account-link.read");
  });

  test("reports a failed lock acquisition as the fixed lock unavailability", async () => {
    const { dependencies } = makeDependencies({
      held: { session: {}, lockUnavailable: true },
    });

    expectUnavailable(await runResolution(dependencies), "account-link.lock");
  });
});
