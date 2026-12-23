import { testEmailAddress } from "@deskohub/test-email";
import { CustomerProfileService as CustomerProfileCapability } from "@deskohub/workspace-backend/features/account/backend/customer-profile.service";
import { ReferralSignupIntentRepository as ReferralSignupIntentRepositoryCapability } from "@deskohub/workspace-backend/features/referrals/signup-intent.repository";
import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { AresLookupFailure } from "@deskohub/ares";
import { DotyposUnavailable } from "@deskohub/dotypos";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlError } from "effect/sql";
import type { CustomerAccountDeletionOutcome } from "@/features/account/backend/current-account-deletion";
import type { saveAccountLocalePreference } from "@/features/account/backend/customer-locale-preference";
import type { CustomerProfile } from "@/features/account/contracts";
import { type Locale, m } from "@/features/i18n";
import { ReferralError } from "@/features/referrals/contracts";
import { ReferralService as Referrals } from "@/features/referrals/referral.service";
import { referralCodeCookieName } from "@/features/referrals/referral-code-cookie";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import {
  type InMemoryReferralCookie,
  RememberedReferral,
} from "@/features/referrals/remembered-referral.service";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { mockWorkspaceActionRequest } from "@/shared/testing/workspace-action-request.test-utils";
import {
  CurrentCustomerAccount,
  requireVerifiedIdentity,
} from "./backend/current-customer-account";
import type { CustomerAccountSession } from "./backend/customer-authentication.service";
import { testSessionProfile } from "./backend/customer-authentication.test-utils";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
  type LinkedCustomerAccount,
} from "./customer-account";

const customerEmail = testEmailAddress("ada");
const sneakyEmail = testEmailAddress("sneaky");

const revalidatePath = mock(
  (_path: string, _type?: "layout" | "page") => undefined
);
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, revalidatePath }));

const request = await mockWorkspaceActionRequest();

let referralsEnabled = true;
const areReferralsEnabled = mock(() => Promise.resolve(referralsEnabled));
const decideReferrals = ReferralReleaseGate.fromDecision;
mock.module("@/features/referrals/referral-release-gate.server", () => ({
  areReferralsEnabled,
  ReferralReleaseGateRequest: Layer.unwrap(
    Effect.promise(areReferralsEnabled).pipe(Effect.map(decideReferrals))
  ),
}));

const cookieAdapterPath = "@/shared/rpc/apply-set-cookies.server";
const { applySetCookies: writeDeletionCookies } = await import(
  "@/shared/rpc/apply-set-cookies.server"
);
let deletionCookieWriteFails = false;
mock.module(cookieAdapterPath, () => ({
  applySetCookies: async (values: readonly string[]) => {
    if (deletionCookieWriteFails)
      throw new Error("Synthetic cookie write failure");
    await writeDeletionCookies(values);
  },
}));

let deleteUser: (args: { body: object; headers: Headers }) => Promise<unknown>;
mock.module("@/features/account/server/auth.server", () => ({
  auth: {
    api: {
      deleteUser: (args: { body: object; headers: Headers }) =>
        deleteUser(args),
    },
  },
}));

type SessionRead = Effect.Effect<
  CustomerAccountSession | null,
  CustomerAccountAccessError
>;
let currentUser: SessionRead;
const realAuthenticationModule = await import(
  "@/features/account/backend/customer-authentication.service"
);
// The action and shared account sections must resolve the same service key.
class Authentication extends realAuthenticationModule.CustomerAuthentication {
  static override Default = Layer.succeed(this, {
    get currentUser() {
      return currentUser;
    },
  });
}
mock.module(
  "@/features/account/backend/customer-authentication.service",
  () => ({
    ...realAuthenticationModule,
    CustomerAuthentication: Authentication,
  })
);

type ProfileInput = {
  firstName: string;
  lastName?: string;
  phone?: string;
};

let resolve: Effect.Effect<LinkedCustomerAccount, CustomerAccountAccessError>;
type SignupIntent = {
  readonly promotionCodeId: string;
  readonly referrerDotyposCustomerId: string;
};
const codeTarget: SignupIntent = {
  promotionCodeId: "@test/promotion-code-id",
  referrerDotyposCustomerId: "70001",
};
type StoredIntent = SignupIntent & {
  readonly code: string;
  readonly outcome: string | null;
  readonly acknowledged: boolean;
};
let storedIntent: StoredIntent | undefined;
const SignupIntents = Context.Service<
  SignupIntents,
  {
    readonly findCodeTarget: (
      code: string
    ) => Effect.Effect<SignupIntent | undefined>;
    readonly find: (
      accountId: string
    ) => Effect.Effect<StoredIntent | undefined>;
    readonly settle: (
      accountId: string,
      promotionCodeId: string,
      outcome: string
    ) => Effect.Effect<boolean>;
    readonly findAttributedCode: (
      customerId: string
    ) => Effect.Effect<string | undefined>;
    readonly acknowledge: (accountId: string) => Effect.Effect<void>;
  }
>()(ReferralSignupIntentRepositoryCapability.key);
Object.assign(SignupIntents, {
  Live: Layer.succeed(SignupIntents, {
    findCodeTarget: () => Effect.succeed(codeTarget),
    find: () => Effect.sync(() => storedIntent),
    settle: (_accountId, _promotionCodeId, outcome) =>
      Effect.sync(() => {
        if (!storedIntent || storedIntent.outcome !== null) return false;
        storedIntent = { ...storedIntent, outcome };
        return true;
      }),
    findAttributedCode: () => Effect.succeed(undefined),
    acknowledge: () =>
      Effect.sync(() => {
        if (storedIntent)
          storedIntent = { ...storedIntent, acknowledged: true };
      }),
  }),
});
// The real account link repository, which the locale preference action loads,
// imports the intent insert; only the service is replaced.
const realSignupIntentModule = await import(
  "@/features/referrals/signup-intent.repository"
);
const backendSignupIntentModule = await import(
  "@deskohub/workspace-backend/features/referrals/signup-intent.repository"
);
mock.module(
  "@deskohub/workspace-backend/features/referrals/signup-intent.repository",
  () => ({
    ...backendSignupIntentModule,
    ReferralSignupIntentRepository: SignupIntents,
  })
);
mock.module("@/features/referrals/signup-intent.repository", () => ({
  ...realSignupIntentModule,
  ReferralSignupIntentRepository: SignupIntents,
}));

let loadedProfile: Effect.Effect<CustomerProfile, CustomerAccountAccessError>;
const profileCalls: { op: string; args: unknown[] }[] = [];
const Profile = Context.Service<
  Profile,
  {
    readonly load: (account: {
      accountId: string;
      dotyposCustomerId: string;
    }) => Effect.Effect<CustomerProfile, CustomerAccountAccessError>;
    readonly update: (
      account: { accountId: string; dotyposCustomerId: string },
      input: ProfileInput
    ) => Effect.Effect<{ firstName: string }, never>;
    readonly create: (
      accountId: string,
      input: ProfileInput,
      signupReferral?: SignupIntent
    ) => Effect.Effect<
      {
        readonly account: { accountId: string; dotyposCustomerId: string };
        readonly profile: { firstName: string };
        readonly created: boolean;
      },
      never
    >;
  }
>()(CustomerProfileCapability.key);
Object.assign(Profile, {
  Live: Layer.succeed(Profile, {
    load: (account) => {
      profileCalls.push({ op: "load", args: [account] });
      return loadedProfile;
    },
    update: (account, input) => {
      profileCalls.push({ op: "update", args: [account, input] });
      return Effect.succeed({ firstName: "Ada" });
    },
    create: (accountId, input, signupReferral) => {
      profileCalls.push({
        op: "create",
        args: [accountId, input, signupReferral],
      });
      // The real link repository stores the intent with the created link.
      storedIntent = signupReferral && {
        ...signupReferral,
        code: "RFL12345",
        outcome: null,
        acknowledged: false,
      };
      return Effect.succeed({
        account: { accountId, dotyposCustomerId: "60222" },
        profile: { firstName: "Ada" },
        created: true,
      });
    },
  }),
});
mock.module("@/features/account/backend/customer-profile.service", () => ({
  CustomerProfileService: Profile,
}));

const referralCalls: { op: string; args: unknown }[] = [];
let availableReferralCode: ReturnType<
  Referrals["Service"]["findAvailableCode"]
>;
let referralAcceptance: ReturnType<Referrals["Service"]["acceptReferral"]>;
let settledReferral: ReturnType<Referrals["Service"]["hasSettledReferral"]>;
Object.assign(Referrals, {
  Live: Layer.mock(Referrals, {
    findAvailableCode: (input) => {
      referralCalls.push({ op: "findAvailableCode", args: input });
      return availableReferralCode;
    },
    acceptReferral: (input) => {
      referralCalls.push({ op: "acceptReferral", args: input });
      return referralAcceptance;
    },
    hasSettledReferral: (input) => {
      referralCalls.push({ op: "hasSettledReferral", args: input });
      return settledReferral;
    },
  }),
});
mock.module("@/features/referrals", () => ({ ReferralService: Referrals }));

type ResolvedStanding = Effect.Success<
  CurrentCustomerAccount["Service"]["resolve"]
>;

/**
 * The standing the account would report: no session is signed out, and
 * `resolve`'s answer becomes the standing the projection reads back as that
 * same answer (see `linked-customer-account.test.ts`).
 */
const resolvedStanding = (session: CustomerAccountSession) =>
  resolve.pipe(
    Effect.map((account) => ({
      kind: "linked" as const,
      account,
      autoLinked: false,
      session,
      reviewMarker: "absent" as const,
    })),
    Effect.catch((failure): Effect.Effect<ResolvedStanding> => {
      const facts = { session, reviewMarker: "absent" as const };
      if (failure.reason === "unauthenticated") {
        return Effect.succeed({ kind: "signed-out" as const });
      }
      if (failure.reason !== "link-required") {
        return Effect.succeed({
          kind: "unavailable" as const,
          failure,
          ...facts,
        });
      }
      if (failure.linkReason === "not-found") {
        return Effect.succeed({ kind: "profile-missing" as const, ...facts });
      }
      if (failure.linkReason === "deletion-requested") {
        return Effect.succeed({ kind: "deletion-pending" as const, ...facts });
      }
      assert(
        failure.linkReason,
        "Expected a reason for the required account link"
      );
      return Effect.succeed({
        kind: "support-required" as const,
        reason: failure.linkReason,
        ...facts,
      });
    })
  );

// The standing over the faked session; completion supplies its resolved
// customer, so settlement never peeks.
CurrentCustomerAccount.Live = Layer.mock(CurrentCustomerAccount, {
  // Peeking never asks Dotypos, so an account without a link is `unlinked`.
  peek: Effect.suspend(() => currentUser).pipe(
    Effect.flatMap((session) =>
      session === null
        ? Effect.succeed({ kind: "signed-out" as const })
        : resolvedStanding(session)
    ),
    Effect.flatMap((standing) => {
      if (standing.kind === "support-required") {
        return Effect.die("Peeking never asks Dotypos");
      }
      return Effect.succeed(
        standing.kind === "profile-missing"
          ? { ...standing, kind: "unlinked" as const }
          : standing
      );
    })
  ),
  resolve: Effect.suspend(() => currentUser).pipe(
    Effect.flatMap((session) =>
      session === null
        ? Effect.succeed({ kind: "signed-out" as const })
        : resolvedStanding(session)
    )
  ),
  requireActive: Effect.suspend(() => currentUser).pipe(
    Effect.flatMap(requireVerifiedIdentity)
  ),
});
// The remembered code lives in the request's referral cookie.
const rememberedReferralCookie: InMemoryReferralCookie = {
  get value() {
    return request.cookie(referralCodeCookieName);
  },
  set value(value) {
    request.setCookie(referralCodeCookieName, value);
  },
};
let rememberedReferralWritable = true;
RememberedReferral.Cookies = Layer.unwrap(
  Effect.sync(() =>
    RememberedReferral.inMemory(rememberedReferralCookie, {
      writable: rememberedReferralWritable,
    })
  )
);

let preferenceSaveEffect: ReturnType<typeof saveAccountLocalePreference> =
  Effect.succeed(undefined);
let preferenceSaveCalls: Array<{
  readonly accountId: Parameters<typeof saveAccountLocalePreference>[0];
  readonly locale: Parameters<typeof saveAccountLocalePreference>[1];
}> = [];

mock.module("@/features/account/backend/customer-locale-preference", () => ({
  saveAccountLocalePreference: (
    ...[accountId, locale]: Parameters<typeof saveAccountLocalePreference>
  ) => {
    preferenceSaveCalls.push({ accountId, locale });
    return preferenceSaveEffect;
  },
}));

let lookupOutcome: Effect.Effect<
  typeof syntheticAresCompany,
  AresLookupFailure
>;
let lookupCalls: string[];
const AresLookup = Context.Service<
  AresLookup,
  {
    readonly lookup: (
      ico: string
    ) => Effect.Effect<typeof syntheticAresCompany, AresLookupFailure>;
  }
>()("@test/ActionsAresLookup");
Object.assign(AresLookup, {
  Live: Layer.succeed(AresLookup, {
    lookup: (ico: string) => {
      lookupCalls.push(ico);
      return lookupOutcome;
    },
  }),
});
mock.module("@deskohub/ares", () => ({
  AresLookupFailure,
  AresLookupService: AresLookup,
}));

const syntheticAresCompany = {
  ico: "27082440",
  obchodniJmeno: "Synthetická testovací s.r.o.",
  dic: "CZ27082440",
  sidlo: {
    nazevUlice: "Testovací ulice",
    cisloDomovni: 123,
    cisloOrientacni: 4,
    nazevObce: "Praha",
    psc: 11000,
    kodStatu: "CZ",
  },
};

const activeSession = {
  accountId: Schema.decodeSync(customerAccountIdSchema)("@test/account-id"),
  email: Schema.decodeSync(reservationCustomerEmailSchema)(customerEmail),
  deletionRequested: false,
  ...testSessionProfile,
} satisfies CustomerAccountSession;

const transportPath = "@/features/account/backend/account-transport.server";
const realTransport = await import(
  "@/features/account/backend/account-transport.server"
);
// Bun patches the imported namespace too, so keep the real function first.
const { deleteAccountWithTransport: deleteLocally } = realTransport;
// The backend's answer in rpc mode; local mode deletes in-process.
let remoteDeletion: CustomerAccountDeletionOutcome | undefined;
mock.module(transportPath, () => ({
  ...realTransport,
  deleteAccountWithTransport: (locale: Locale) =>
    remoteDeletion === undefined
      ? deleteLocally(locale)
      : Effect.succeed(remoteDeletion),
}));

describe("account actions", () => {
  beforeEach(() => {
    profileCalls.length = 0;
    referralCalls.length = 0;
    storedIntent = undefined;
    availableReferralCode = Effect.succeed(
      Schema.decodeSync(ReferralCode)("RFL12345")
    );
    referralAcceptance = Effect.succeed({ kind: "accepted" });
    settledReferral = Effect.succeed(false);
    rememberedReferralWritable = true;
    revalidatePath.mockClear();
    referralsEnabled = true;
    areReferralsEnabled.mockReset();
    areReferralsEnabled.mockImplementation(() =>
      Promise.resolve(referralsEnabled)
    );
    currentUser = Effect.succeed(activeSession);
    resolve = Effect.succeed({
      accountId: activeSession.accountId,
      dotyposCustomerId: Schema.decodeSync(dotyposCustomerIdSchema)("60111"),
    });
    deleteUser = () => Promise.resolve({ headers: new Headers() });
    deletionCookieWriteFails = false;
    remoteDeletion = undefined;
    preferenceSaveEffect = Effect.succeed(undefined);
    preferenceSaveCalls = [];
    request.reset();
  });

  const importActions = () => import("./actions");

  test("creates the profile from the verified session when no profile matches", async () => {
    resolve = Effect.fail(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "not-found",
      })
    );
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({ firstName: "Ada" });

    expect(result).toEqual({ data: { status: "completed" } });
    expect(profileCalls.map(({ op }) => op)).toEqual(["create"]);
    expect(profileCalls.map(({ args }) => args)).toEqual([
      ["@test/account-id", { firstName: "Ada" }, undefined],
    ]);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  const resolveAsNewCustomerUntilCreated = () => {
    resolve = Effect.suspend(() =>
      profileCalls.some(({ op }) => op === "create")
        ? Effect.succeed({
            accountId: activeSession.accountId,
            dotyposCustomerId: Schema.decodeSync(dotyposCustomerIdSchema)(
              "60222"
            ),
          })
        : Effect.fail(
            new CustomerAccountAccessError({
              reason: "link-required",
              linkReason: "not-found",
            })
          )
    );
  };

  test("stores the entered referral with the new link and records it afterwards", async () => {
    resolveAsNewCustomerUntilCreated();
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: " rfl12345 ",
    });

    expect(result).toEqual({
      data: { status: "completed", referral: { status: "applied" } },
    });
    expect(profileCalls).toEqual([
      {
        op: "create",
        args: ["@test/account-id", { firstName: "Ada" }, codeTarget],
      },
    ]);
    expect(referralCalls).toEqual([
      { op: "findAvailableCode", args: { code: "rfl12345" } },
      {
        op: "acceptReferral",
        args: {
          code: "RFL12345",
          customerAccountId: "@test/account-id",
          dotyposCustomerId: "60222",
        },
      },
    ]);
    expect(storedIntent?.outcome).toBe("applied");
  });

  test("reports an unavailable typed referral code on its field and creates nothing", async () => {
    resolveAsNewCustomerUntilCreated();
    availableReferralCode = Effect.succeed(undefined);
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFLGONE1",
      prefilledReferralCode: "RFL12345",
    });

    expect(result).toEqual({
      data: { status: "referral-code-unavailable" },
    });
    expect(profileCalls).toEqual([]);
    expect(referralCalls.map(({ op }) => op)).toEqual(["findAvailableCode"]);
  });

  test("completes without a referral when the shared-link code cannot be checked", async () => {
    resolveAsNewCustomerUntilCreated();
    availableReferralCode = Effect.fail(
      new SqlError.SqlError({
        reason: new SqlError.UnknownError({
          cause: new Error("synthetic connection refused"),
          message: "synthetic connection refused",
          operation: "query",
        }),
      })
    );
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "rfl12345",
      prefilledReferralCode: "RFL12345",
    });

    expect(result).toEqual({ data: { status: "completed" } });
    expect(profileCalls.map(({ args }) => args[3])).toEqual([undefined]);
    expect(referralCalls.map(({ op }) => op)).toEqual(["findAvailableCode"]);
  });

  test("reports the referral as not applied when the account already has one", async () => {
    resolveAsNewCustomerUntilCreated();
    referralAcceptance = Effect.fail(
      new ReferralError({ reason: "already_attributed" })
    );
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFL12345",
    });

    expect(result).toEqual({
      data: {
        status: "completed",
        referral: { status: "not-applied", reason: "already-referred" },
      },
    });
    expect(referralCalls.map(({ op }) => op)).toEqual([
      "findAvailableCode",
      "acceptReferral",
    ]);
    expect(storedIntent?.outcome).toBe("already-referred");
  });

  test("records a typed referral code instead of the remembered one", async () => {
    resolveAsNewCustomerUntilCreated();
    rememberedReferralCookie.value = "RFLCOOKIE";
    const { completeCustomerProfile } = await importActions();

    await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFLTYPED1",
      prefilledReferralCode: "RFLCOOKIE",
    });

    expect(referralCalls[0]).toEqual({
      op: "findAvailableCode",
      args: { code: "RFLTYPED1" },
    });
  });

  test("forgets the remembered code once completion leaves the customer's referral settled", async () => {
    resolveAsNewCustomerUntilCreated();
    rememberedReferralCookie.value = "RFL12345";
    settledReferral = Effect.succeed(true);
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFL12345",
      prefilledReferralCode: "RFL12345",
    });

    expect(result).toEqual({
      data: { status: "completed", referral: { status: "applied" } },
    });
    expect(referralCalls.at(-1)).toEqual({
      op: "hasSettledReferral",
      args: { dotyposCustomerId: "60222" },
    });
    expect(rememberedReferralCookie.value).toBeUndefined();
  });

  test("decides the referral program once per action, so a later flag outage cannot skip its referral work", async () => {
    resolveAsNewCustomerUntilCreated();
    rememberedReferralCookie.value = "RFL12345";
    settledReferral = Effect.succeed(true);
    // The first evaluation succeeds; any later one would fail closed.
    areReferralsEnabled
      .mockImplementationOnce(() => Promise.resolve(true))
      .mockImplementation(() => Promise.resolve(false));
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFL12345",
      prefilledReferralCode: "RFL12345",
    });

    expect(areReferralsEnabled).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      data: { status: "completed", referral: { status: "applied" } },
    });
    // The remembered-code reader used the same decision as the completion.
    expect(rememberedReferralCookie.value).toBeUndefined();
  });

  test("keeps the remembered code while the customer's referral is open or unknown", async () => {
    resolveAsNewCustomerUntilCreated();
    rememberedReferralCookie.value = "RFL12345";
    referralAcceptance = Effect.fail(
      new ReferralError({ reason: "pending_payment" })
    );
    const { completeCustomerProfile } = await importActions();

    const pending = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFL12345",
      prefilledReferralCode: "RFL12345",
    });
    expect(pending).toEqual({
      data: { status: "completed", referral: { status: "pending" } },
    });

    settledReferral = Effect.fail(
      new DotyposUnavailable({
        operation: "listReservations",
        reason: "server",
      })
    );
    const unknown = await completeCustomerProfile({ firstName: "Ada" });
    expect(unknown).toEqual({ data: { status: "completed" } });

    expect(
      referralCalls.filter(({ op }) => op === "hasSettledReferral")
    ).toHaveLength(2);
    expect(rememberedReferralCookie.value).toBe("RFL12345");
  });

  test("completes the profile when the settled code cannot be forgotten", async () => {
    rememberedReferralCookie.value = "RFL12345";
    rememberedReferralWritable = false;
    settledReferral = Effect.succeed(true);
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({ firstName: "Ada" });

    expect(result).toEqual({ data: { status: "completed" } });
    expect(rememberedReferralCookie.value).toBe("RFL12345");
  });

  test("never checks whether the referral is settled without a remembered code", async () => {
    resolveAsNewCustomerUntilCreated();
    settledReferral = Effect.succeed(true);
    const { completeCustomerProfile } = await importActions();

    await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFL12345",
    });

    expect(referralCalls.map(({ op }) => op)).toEqual([
      "findAvailableCode",
      "acceptReferral",
    ]);
    expect(rememberedReferralCookie.value).toBeUndefined();
  });

  test("ignores a referral code when completion finds an already linked customer", async () => {
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFL12345",
    });

    expect(result).toEqual({ data: { status: "completed" } });
    expect(profileCalls).toEqual([
      {
        op: "update",
        args: [
          { accountId: "@test/account-id", dotyposCustomerId: "60111" },
          { firstName: "Ada" },
        ],
      },
    ]);
    expect(referralCalls).toEqual([]);
  });

  test("updates the profile when the account already links a customer", async () => {
    const { updateCustomerProfile } = await importActions();

    const result = await updateCustomerProfile({ firstName: "Grace" });

    expect(result).toEqual({ data: { status: "updated" } });
    expect(profileCalls.map(({ op }) => op)).toEqual(["update"]);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  describe("phone in the action's locale", () => {
    const germanMobile = { firstName: "Ada", phone: "0151 23456789" };

    test.each(["completeCustomerProfile", "updateCustomerProfile"] as const)(
      "%s saves a phone without a country calling code in the locale's region",
      async (actionName) => {
        const actions = await importActions();
        request.setReferer("https://deskohub.test/de-DE/account");

        const result = await actions[actionName](germanMobile);

        expect(result.data).toBeTruthy();
        expect(profileCalls.map(({ args }) => args[1])).toEqual([
          { firstName: "Ada", phone: "+4915123456789" },
        ]);
      }
    );

    test.each(["completeCustomerProfile", "updateCustomerProfile"] as const)(
      "%s rejects that phone from a Czech page",
      async (actionName) => {
        const actions = await importActions();
        request.setReferer("https://deskohub.test/cs-CZ/account");

        const result = await actions[actionName](germanMobile);

        expect(result.validationErrors).toBeTruthy();
        expect(profileCalls).toHaveLength(0);
      }
    );
  });

  test("rejects an email in the profile input and never forwards profile fields containing one", async () => {
    const { updateCustomerProfile } = await importActions();

    const malformedProfile = {
      firstName: "Ada",
      email: sneakyEmail,
    };
    const result = await updateCustomerProfile(malformedProfile);

    expect(result.validationErrors).toBeTruthy();
    expect(profileCalls).toHaveLength(0);
    expect(JSON.stringify(profileCalls)).not.toContain(sneakyEmail);
  });

  test("returns the localized profile error when the resolver blocks the edit", async () => {
    resolve = Effect.fail(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      })
    );
    const { updateCustomerProfile } = await importActions();

    const result = await updateCustomerProfile({ firstName: "Ada" });

    expect(result.serverError).toBe(
      m.accountDeletionPendingError({}, { locale: "en-US" })
    );
    expect(profileCalls).toHaveLength(0);
  });

  test("never creates or updates a profile when resolution reports an unusable exact-email profile", async () => {
    resolve = Effect.fail(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "unusable",
      })
    );
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({ firstName: "Ada" });

    expect(result.serverError).toBeTruthy();
    expect(profileCalls).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  // A cookie write makes Next re-render the referring page under its old
  // locale in the save's response while the locale switch navigates away
  // from it; the error page flashed in that window. The proxy moves the
  // locale cookie on the navigated page.
  test("leaves the locale cookie to the proxy", async () => {
    const { updateLocalePreference } = await importActions();

    await updateLocalePreference({ locale: "cs-CZ" });

    expect(preferenceSaveCalls).toHaveLength(1);
    expect(request.cookieWrites()).toEqual([]);
  });

  test("ignores a submitted referral code while the referral program is withheld", async () => {
    referralsEnabled = false;
    resolveAsNewCustomerUntilCreated();
    availableReferralCode = Effect.succeed(undefined);
    rememberedReferralCookie.value = "RFL12345";
    settledReferral = Effect.succeed(true);
    const { completeCustomerProfile } = await importActions();

    const result = await completeCustomerProfile({
      firstName: "Ada",
      referralCode: "RFLGONE1",
      prefilledReferralCode: "RFL12345",
    });

    expect(result).toEqual({ data: { status: "completed" } });
    expect(profileCalls).toEqual([
      {
        op: "create",
        args: ["@test/account-id", { firstName: "Ada" }, undefined],
      },
    ]);
    expect(storedIntent).toBeUndefined();
    expect(referralCalls).toEqual([]);
    expect(rememberedReferralCookie.value).toBe("RFL12345");
  });

  test("acknowledges the settled signup referral notice", async () => {
    storedIntent = {
      ...codeTarget,
      code: "RFL12345",
      outcome: "applied",
      acknowledged: false,
    };
    const { acknowledgeSignupReferralNotice } = await importActions();

    const result = await acknowledgeSignupReferralNotice({});

    expect(result).toEqual({ data: { status: "acknowledged" } });
    expect(storedIntent?.acknowledged).toBe(true);
  });

  test("leaves the signup referral notice untouched while the referral program is withheld", async () => {
    referralsEnabled = false;
    storedIntent = {
      ...codeTarget,
      code: "RFL12345",
      outcome: "applied",
      acknowledged: false,
    };
    const { acknowledgeSignupReferralNotice } = await importActions();

    const result = await acknowledgeSignupReferralNotice({});

    expect(result.serverError).toBe(
      m.accountUnavailableDescription({}, { locale: "en-US" })
    );
    expect(areReferralsEnabled).toHaveBeenCalledTimes(1);
    expect(storedIntent?.acknowledged).toBe(false);
  });

  test("saves the locale preference for the verified account", async () => {
    const { updateLocalePreference } = await importActions();

    const result = await updateLocalePreference({ locale: "cs-CZ" });

    expect(result).toEqual({ data: { status: "saved" } });
    expect(preferenceSaveCalls).toEqual([
      { accountId: activeSession.accountId, locale: "cs-CZ" },
    ]);
    expect(profileCalls).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("returns the session-expired error without saving when unauthenticated", async () => {
    currentUser = Effect.succeed(null);
    const { updateLocalePreference } = await importActions();

    const result = await updateLocalePreference({ locale: "cs-CZ" });

    expect(result.serverError).toBe(
      m.accountSessionExpired({}, { locale: "en-US" })
    );
    expect(preferenceSaveCalls).toHaveLength(0);
  });

  test("reads the stored profile, none without a linked customer", async () => {
    const { readCustomerProfile } = await importActions();
    const profile = {
      firstName: "Ada",
      lastName: null,
      phone: null,
      billing: null,
    };
    loadedProfile = Effect.succeed(profile);

    expect(await readCustomerProfile({})).toEqual({ data: { profile } });
    expect(profileCalls.map(({ op }) => op)).toEqual(["load"]);

    resolve = Effect.fail(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "not-found",
      })
    );
    expect(await readCustomerProfile({})).toEqual({ data: { profile: null } });
  });

  test("doesn't read an unreadable or signed-out profile as missing", async () => {
    const { readCustomerProfile } = await importActions();
    loadedProfile = Effect.fail(
      new CustomerAccountAccessError({ reason: "unavailable" })
    );

    expect(await readCustomerProfile({})).toEqual({
      serverError: m.accountUnavailableDescription({}, { locale: "en-US" }),
    });

    currentUser = Effect.succeed(null);
    expect(await readCustomerProfile({})).toEqual({
      serverError: m.accountSessionExpired({}, { locale: "en-US" }),
    });

    currentUser = Effect.succeed(activeSession);
    resolve = Effect.fail(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      })
    );
    expect(await readCustomerProfile({})).toEqual({
      serverError: m.accountDeletionPendingError({}, { locale: "en-US" }),
    });
  });

  test("returns the deletion-pending error when the account is being deleted", async () => {
    preferenceSaveEffect = Effect.fail(
      new CustomerAccountAccessError({
        reason: "link-required",
        linkReason: "deletion-requested",
      })
    );
    const { updateLocalePreference } = await importActions();

    const result = await updateLocalePreference({ locale: "en-US" });

    expect(result.serverError).toBe(
      m.accountDeletionPendingError({}, { locale: "en-US" })
    );
    expect(preferenceSaveCalls).toHaveLength(1);
    expect(request.cookieWrites()).toEqual([]);
  });

  test("deletes through the Better Auth endpoint and revalidates every account path", async () => {
    const seen: { body: object; headers: Headers }[] = [];
    deleteUser = async (args) => {
      seen.push(args);
      return {
        headers: new Headers({
          "set-cookie":
            "__Secure-better-auth.session_token=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
        }),
      };
    };
    const { deleteCustomerAccount } = await importActions();

    const result = await deleteCustomerAccount({ confirmed: true });

    expect(result).toEqual({ data: { status: "deleted" } });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.get("referer")).toContain("deskohub.test");
    expect(request.cookieWrites()).toEqual([
      { name: "__Secure-better-auth.session_token", value: "" },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("applies the backend's cookie-clearing headers in rpc mode and revalidates", async () => {
    let localDeletions = 0;
    deleteUser = async () => {
      localDeletions += 1;
      return { headers: new Headers() };
    };
    remoteDeletion = {
      status: "deleted",
      setCookies: [
        "__Secure-better-auth.session_token=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
      ],
    };
    const { deleteCustomerAccount } = await importActions();

    expect(await deleteCustomerAccount({ confirmed: true })).toEqual({
      data: { status: "deleted" },
    });
    expect(localDeletions).toBe(0);
    expect(request.cookieWrites()).toEqual([
      { name: "__Secure-better-auth.session_token", value: "" },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("revalidates without writing cookies when the backend asks for reauthentication", async () => {
    remoteDeletion = { status: "reauthentication-required" };
    const { deleteCustomerAccount } = await importActions();

    expect(await deleteCustomerAccount({ confirmed: true })).toEqual({
      data: { status: "reauthentication-required" },
    });
    expect(request.cookieWrites()).toEqual([]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("reports a completed deletion when clearing the browser cookie fails", async () => {
    deletionCookieWriteFails = true;
    deleteUser = async () => ({
      headers: new Headers({
        "set-cookie":
          "__Secure-better-auth.session_token=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
      }),
    });
    const { deleteCustomerAccount } = await importActions();

    expect(await deleteCustomerAccount({ confirmed: true })).toEqual({
      data: { status: "deleted" },
    });
    expect(request.cookieWrites()).toEqual([]);
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });

  test("asks for reauthentication when the delete endpoint reports a stale session", async () => {
    const { APIError } = await import("better-auth");
    deleteUser = () => {
      throw new APIError("BAD_REQUEST", {
        message: "Session expired. Re-authenticate to perform this action.",
        code: "SESSION_EXPIRED",
      });
    };
    const { deleteCustomerAccount } = await importActions();

    const result = await deleteCustomerAccount({ confirmed: true });

    expect(result).toEqual({ data: { status: "reauthentication-required" } });
  });

  test("asks for reauthentication when the session is already gone", async () => {
    currentUser = Effect.succeed(null);

    let deleteUserCalls = 0;
    deleteUser = () => {
      deleteUserCalls += 1;
      return Promise.resolve({ success: true });
    };
    const { deleteCustomerAccount } = await importActions();

    const result = await deleteCustomerAccount({ confirmed: true });

    expect(result).toEqual({ data: { status: "reauthentication-required" } });
    expect(deleteUserCalls).toBe(0);
  });

  test("reports a retryable failure when the session cannot be read", async () => {
    const { customerAccountUnavailable } = await import("./customer-account");
    currentUser = Effect.fail(
      customerAccountUnavailable("authentication.session")
    );

    let deleteUserCalls = 0;
    deleteUser = () => {
      deleteUserCalls += 1;
      return Promise.resolve({ success: true });
    };
    const { deleteCustomerAccount } = await importActions();

    const result = await deleteCustomerAccount({ confirmed: true });

    expect(result).toEqual({ data: { status: "failed" } });
    expect(deleteUserCalls).toBe(0);
  });

  test("reports a refusal when the endpoint refuses to delete a review account", async () => {
    const { APIError } = await import("better-auth");
    deleteUser = () => {
      throw new APIError("FORBIDDEN", {
        code: "REVIEW_ACCOUNT_DELETION_REFUSED",
        message: "A review account can't be deleted.",
      });
    };
    const { deleteCustomerAccount } = await importActions();

    const result = await deleteCustomerAccount({ confirmed: true });

    expect(result).toEqual({ data: { status: "refused" } });
  });

  test("reports a retryable failure for other endpoint errors and keeps the account", async () => {
    const { APIError } = await import("better-auth");
    deleteUser = () => {
      throw new APIError("INTERNAL_SERVER_ERROR", {
        message: "beforeDelete failed",
      });
    };
    const { deleteCustomerAccount } = await importActions();

    const result = await deleteCustomerAccount({ confirmed: true });

    expect(result).toEqual({ data: { status: "failed" } });
    expect(revalidatePath).toHaveBeenCalledWith("/en-US/account", "layout");
  });
});

describe("account ARES business lookup action", () => {
  beforeEach(() => {
    profileCalls.length = 0;
    revalidatePath.mockClear();
    currentUser = Effect.succeed(activeSession);
    resolve = Effect.succeed({
      accountId: activeSession.accountId,
      dotyposCustomerId: Schema.decodeSync(dotyposCustomerIdSchema)("60111"),
    });
    lookupCalls = [];
    lookupOutcome = Effect.succeed(syntheticAresCompany);
  });

  const importActions = () => import("./actions");

  test("returns the mapped billing draft for a found company with one provider call", async () => {
    const { lookupAresBusiness } = await importActions();

    const result = await lookupAresBusiness({ ico: " 27082440 " });

    expect(result).toEqual({
      data: {
        status: "found",
        company: {
          companyName: "Synthetická testovací s.r.o.",
          companyId: "27082440",
          vatId: "CZ27082440",
          addressLine1: "Testovací ulice 123/4",
          city: "Praha",
          zip: "11000",
          country: "CZ",
        },
      },
    });
    expect(lookupCalls).toEqual(["27082440"]);
    expect(profileCalls).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  test("reports an unavailable registry as retryable", async () => {
    lookupOutcome = Effect.fail(
      new AresLookupFailure({ reason: "Unavailable" })
    );
    const { lookupAresBusiness } = await importActions();

    const result = await lookupAresBusiness({ ico: "27082440" });

    expect(result).toEqual({
      data: {
        status: "unavailable",
        message:
          "The business registry is temporarily unavailable. Please try again in a moment.",
      },
    });
  });

  test("never looks up a company without a verified session", async () => {
    currentUser = Effect.succeed(null);
    const { lookupAresBusiness } = await importActions();

    const result = await lookupAresBusiness({ ico: "27082440" });

    expect(result.serverError).toBe(
      "Your session has expired. Please sign in again."
    );
    expect(lookupCalls).toHaveLength(0);
  });

  test("succeeds for a verified unlinked account without resolving the customer", async () => {
    let resolverRuns = 0;
    resolve = Effect.suspend(() => {
      resolverRuns += 1;
      return Effect.fail(
        new CustomerAccountAccessError({
          reason: "link-required",
          linkReason: "not-found",
        })
      );
    });
    const { lookupAresBusiness } = await importActions();

    const result = await lookupAresBusiness({ ico: "27082440" });

    expect(result).toEqual({
      data: {
        status: "found",
        company: {
          companyName: "Synthetická testovací s.r.o.",
          companyId: "27082440",
          vatId: "CZ27082440",
          addressLine1: "Testovací ulice 123/4",
          city: "Praha",
          zip: "11000",
          country: "CZ",
        },
      },
    });
    expect(lookupCalls).toEqual(["27082440"]);
    // The read-only lookup must not run any resolver-owned write seam:
    // no resolution (which can reactivate and claim), no profile
    // classification, create, update, or patch.
    expect(resolverRuns).toBe(0);
    expect(profileCalls).toHaveLength(0);
  });

  test("never looks up a company while deletion is pending", async () => {
    currentUser = Effect.succeed({
      ...activeSession,
      deletionRequested: true,
    });
    const { lookupAresBusiness } = await importActions();

    const result = await lookupAresBusiness({ ico: "27082440" });

    expect(result.serverError).toBe(
      m.accountDeletionPendingError({}, { locale: "en-US" })
    );
    expect(lookupCalls).toHaveLength(0);
    expect(profileCalls).toHaveLength(0);
  });
});
