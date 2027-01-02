import "@/shared/testing/workspace-test-env";
import "@/shared/polyfills/temporal";

import { beforeEach, expect, mock, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import type { HeldEntryPack } from "@deskohub/workspace-backend/features/passes/backend/held-entry-packs";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import { previewTaskPublication } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import { installedPreviewStatement } from "@deskohub/workspace-backend/shared/preview-host-markers.test-utils";
import { configured } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { noCoworkBookingPasses } from "@deskohub/workspace-domain/features/cowork/cowork-entry-packs";
import {
  Caller,
  PassesRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { RpcServer } from "effect/rpc";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import { syntheticDatabaseUrl } from "@/shared/rpc/preview-cache-receiver.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import {
  apiEnv,
  bindingFor,
} from "@/shared/rpc/preview-frontend-startup.test-utils";
import {
  publicApiPreviews,
  runInInstalledPreview,
  runInStalePreviewContinuation,
} from "@/shared/rpc/preview-public-inventory.test-utils";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";

type Database = WorkspaceDatabase["Service"]["db"];

import {
  type HeldUnlimitedPass,
  unlimitedPass as heldPass,
  PassReadFailure,
} from "./cowork-customer-passes.test-utils";

type Coverage = Effect.Success<
  ReturnType<
    typeof import("@deskohub/workspace-backend/features/passes/backend/unlimited-pass-window").listUnlimitedPassCoverageWindows
  >
>;

/** One deployment's pass records, by the account that holds them. */
type Ledger = {
  readonly packs?: Readonly<Record<string, readonly HeldEntryPack[]>>;
  readonly unlimited?: Readonly<Record<string, readonly HeldUnlimitedPass[]>>;
  readonly coverage?: Coverage;
  readonly unreadable?: "packs" | "unlimited" | "coverage";
};
type Host = {
  readonly ledger: Ledger;
  readonly reads: string[];
  readonly claims: { accountId: string; signedInAt: string }[];
  readonly locales: string[];
};
const hosts = new WeakMap<object, Host>();
const hostOf = (db: Database) => {
  const host = hosts.get(db);
  if (!host) throw new Error("Passes were read from an unknown database");
  return host;
};
const currentHost = Effect.map(WorkspaceDatabase, ({ db }) => hostOf(db));
const readAs = <A>(
  host: Host,
  source: NonNullable<Ledger["unreadable"]>,
  accountId: string,
  value: A
) =>
  Effect.suspend(() => {
    host.reads.push(`${source}:${accountId}`);
    return host.ledger.unreadable === source
      ? Effect.fail(new PassReadFailure())
      : Effect.succeed(value);
  });

// Each deployment's database answers for itself; the rules above the reads,
// the session, the handler and the transport are the real ones.
const backend = "@deskohub/workspace-backend/features/passes/backend";
const packReads = await import(
  "@deskohub/workspace-backend/features/passes/backend/held-entry-packs"
);
mock.module(`${backend}/held-entry-packs`, () => ({
  ...packReads,
  listHeldEntryPacks: (accountId: string) =>
    Effect.gen(function* () {
      const host = yield* currentHost;
      const caller = yield* Effect.serviceOption(Caller);
      if (Option.isSome(caller)) host.locales.push(caller.value.locale);
      return yield* readAs(
        host,
        "packs",
        accountId,
        (host.ledger.packs?.[accountId] ?? []).map((pack) =>
          // The recovered claim shows in the read that follows it.
          host.claims.some((claim) => claim.accountId === accountId)
            ? { ...pack, giftClaimedAt: pack.giftIssuedAt }
            : pack
        )
      );
    }),
}));
const unlimitedReads = await import(
  "@deskohub/workspace-backend/features/passes/backend/held-unlimited-passes"
);
mock.module(`${backend}/held-unlimited-passes`, () => ({
  ...unlimitedReads,
  listHeldUnlimitedPasses: (accountId: string) =>
    Effect.flatMap(currentHost, (host) =>
      readAs(
        host,
        "unlimited",
        accountId,
        host.ledger.unlimited?.[accountId] ?? []
      )
    ),
}));
const windows = await import(
  "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-window"
);
mock.module(`${backend}/unlimited-pass-window`, () => ({
  ...windows,
  listUnlimitedPassCoverageWindows: (db: Database, accountId: string) =>
    readAs(hostOf(db), "coverage", accountId, hostOf(db).ledger.coverage ?? []),
}));
const giftClaims = await import(
  "@deskohub/workspace-backend/features/passes/backend/claim-entry-pack-gifts"
);
mock.module(`${backend}/claim-entry-pack-gifts`, () => ({
  ...giftClaims,
  claimEntryPackGifts: (accountId: string, signedInAt: Temporal.Instant) =>
    Effect.gen(function* () {
      const host = yield* currentHost;
      host.claims.push({ accountId, signedInAt: signedInAt.toString() });
    }),
}));
const containerDotypos = await import(
  "@deskohub/workspace-backend/shared/container-dotypos"
);
mock.module("@deskohub/workspace-backend/shared/container-dotypos", () => ({
  ...containerDotypos,
  ContainerDotypos: Layer.mock(DotyposService, {}),
}));

// The page reads the visitor's cookies through Next.
const requestHeaders = new AsyncLocalStorage<Headers>();
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  headers: async () => requestHeaders.getStore() ?? new Headers(),
}));

const makeHost = async (ledger: Ledger) => {
  const database = await makeRecordingWorkspaceDatabase();
  const host: Host = { ledger, reads: [], claims: [], locales: [] };
  hosts.set(database.db, host);
  return { ...host, layer: database.layer };
};

// The website's own database and session, which an installed preview must
// never open.
let website = await makeHost({});
let websiteAccount: CurrentCustomerAccount["Service"]["requireActive"];
let websiteBuilds = 0;
const onWebsite = <A, E, R>(layer: () => Layer.Layer<A, E, R>) =>
  Layer.unwrap(
    Effect.sync(() => {
      websiteBuilds += 1;
      return layer();
    })
  );
WorkspaceDatabase.Default = onWebsite(() => website.layer);
CurrentCustomerAccount.Live = onWebsite(() =>
  Layer.mock(CurrentCustomerAccount, { requireActive: websiteAccount })
);

const { CallerContextLive } = await import("@deskohub/workspace-backend");
const { PassesRpcHandlers } = await import(
  "@deskohub/workspace-backend/features/passes/passes-rpc-handlers"
);
const { testCustomerSession } = await import(
  "@/features/account/backend/account-operations.test-utils"
);
const { requireVerifiedIdentity } = await import(
  "@/features/account/backend/current-customer-account"
);
const { loadCoworkFormPasses } = await import(
  "./cowork-passes-transport.server"
);

const signedInAt = new Date("2026-01-05T09:00:00Z");
type Session = {
  readonly user: string;
  readonly deletionRequested?: true;
  readonly credential?: true;
  readonly unverified?: true;
};
const sessions = {
  ada: { user: "ada" },
  grace: { user: "grace" },
  gifted: { user: "gifted", credential: true },
  leaving: { user: "leaving", deletionRequested: true },
  unverified: { user: "unverified", unverified: true },
  reviewer: { user: "reviewer" },
} satisfies Record<string, Session>;
const sessionCookie = "__Secure-better-auth.session_token";

const authority = (sessionReadFails: boolean) =>
  Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async ({ headers }) => {
      if (sessionReadFails) throw new Error("session store is down");
      const token = headers.get("cookie")?.replace(`${sessionCookie}=`, "");
      const session: Session | undefined = Object.entries(sessions).find(
        ([name]) => name === token
      )?.[1];
      if (!session) return null;
      return {
        user: {
          id: session.user,
          email: testEmailAddress(session.user),
          emailVerified: !session.unverified,
          name: "Synthetic Customer",
          createdAt: signedInAt,
          updatedAt: signedInAt,
          ...(session.deletionRequested && {
            deletionRequestedAt: signedInAt,
          }),
        },
        session: {
          createdAt: signedInAt,
          signedInWithCredential: session.credential ?? false,
        },
      };
    },
  });

const openPreview = publicApiPreviews();
const open = async (
  ledger: Ledger = {},
  {
    target = own,
    sessionReadFails = false,
    olderApi = false,
    incompleteApi = false,
  }: {
    readonly target?: PreviewProofTarget;
    readonly sessionReadFails?: boolean;
    readonly olderApi?: boolean;
    readonly incompleteApi?: boolean;
  } = {}
) => {
  const host = await makeHost(ledger);
  const { dotypos, calendarResources, calendar } = makePreviewHarness("cowork");
  const services = Layer.mergeAll(
    configured({ ...apiEnv(target), DATABASE_URL: syntheticDatabaseUrl }),
    installedPreviewStatement(bindingFor(target)),
    incompleteApi
      ? previewTaskPublication(undefined)
      : previewExternalProviders({
          binding: bindingFor(target),
          role: "api",
          dotypos,
          calendarResources,
          calendar,
        }),
    host.layer,
    // The form reads take no account lock.
    Layer.mock(WorkspaceDatabaseAdvisoryLock, {}),
    authority(sessionReadFails),
    Layer.mock(ReviewAccounts, {
      isReviewAccount: (accountId) => Effect.succeed(accountId === "reviewer"),
    })
  );
  const preview = await openPreview(target, (path) => {
    const serve = {
      path,
      protocol: "http" as const,
      disableFatalDefects: true,
    };
    return (
      olderApi
        ? RpcServer.layerHttp({
            ...serve,
            group: PassesRpcs.omit("Passes.coworkBookingPasses"),
          })
        : RpcServer.layerHttp({ ...serve, group: PassesRpcs })
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          PassesRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          WorkspaceRpcSerialization
        ).pipe(Layer.provide(services))
      )
    );
  });
  return { ...preview, ...host };
};

type LoadInput = Parameters<typeof loadCoworkFormPasses>[0];
const signedInHeaders = (session?: string) =>
  new Headers({
    cookie: session ? `${sessionCookie}=${session}; theme=dark` : "theme=dark",
  });
const load = (
  session?: keyof typeof sessions,
  restored?: LoadInput["restored"]
) =>
  requestHeaders.run(signedInHeaders(session), () =>
    loadCoworkFormPasses({ locale: "cs-CZ", restored })
  );
const path = "/cs-CZ/reservation/cowork";
const loadOn = (
  preview: Awaited<ReturnType<typeof open>>,
  ...input: Parameters<typeof load>
) => runInInstalledPreview(preview, path, () => load(...input));

const today = getCurrentWorkspaceDate();
const day = (offset: number) =>
  plainDateStringSchema.make(today.add({ days: offset }).toString());
const boughtAt = Temporal.Instant.from("2026-01-02T10:00:00Z");
const entryPack = (overrides: Partial<HeldEntryPack> = {}): HeldEntryPack => ({
  id: orderIdSchema.make(crypto.randomUUID()),
  tier: "open-space",
  entryCount: 5,
  entriesLeft: 3,
  status: "active",
  paidAt: boughtAt,
  validFrom: day(-10),
  validUntil: day(30),
  claimedDates: [],
  bookedDates: [],
  reservedEntryDates: {},
  giftIssuedAt: null,
  giftClaimedAt: null,
  giftPaymentIsUsable: true,
  ...overrides,
});
const unlimitedPass = () =>
  heldPass({
    buyerAccountId: testCustomerSession.accountId,
    validFrom: day(-3),
    validUntil: day(27),
    paidAt: boughtAt,
    grantedAt: boughtAt,
  });
const bookable = ({
  id,
  tier,
  entryCount,
  entriesLeft,
  validFrom,
  validUntil,
}: HeldEntryPack) => ({
  id,
  tier,
  entryCount,
  entriesLeft,
  validFrom,
  validUntil,
});

const visitor = {
  bookingPasses: noCoworkBookingPasses,
  passPurchaseOffered: true,
};
const unread = {
  bookingPasses: noCoworkBookingPasses,
  passPurchaseOffered: false,
};

beforeEach(async () => {
  website = await makeHost({});
  websiteAccount = requireVerifiedIdentity(null);
  websiteBuilds = 0;
});

const rpcCalls = ({ envelopes }: Awaited<ReturnType<typeof open>>) =>
  envelopes.filter(({ method }) => method === "POST").length;

test("reads each customer's own passes from the API paired with the website they opened", async () => {
  const adaHere = entryPack({ claimedDates: [day(-1), day(2)] });
  const graceHere = entryPack({ tier: "reserved-desk", entriesLeft: 1 });
  const adaThere = entryPack({ entryCount: 10, entriesLeft: 9 });
  const here = await open({
    packs: { ada: [adaHere], grace: [graceHere] },
    unlimited: { grace: [unlimitedPass()] },
  });
  const there = await open({ packs: { ada: [adaThere] } }, { target: sibling });

  expect(
    await Promise.all([
      loadOn(here, "ada"),
      loadOn(here, "grace"),
      loadOn(there, "ada"),
      loadOn(there, "grace"),
    ])
  ).toEqual([
    {
      // A past claim no longer matters; an upcoming one does.
      bookingPasses: { packs: [bookable(adaHere)], claimedDates: [day(2)] },
      passPurchaseOffered: true,
    },
    {
      bookingPasses: { packs: [bookable(graceHere)], claimedDates: [] },
      passPurchaseOffered: false,
    },
    {
      bookingPasses: { packs: [bookable(adaThere)], claimedDates: [] },
      passPurchaseOffered: true,
    },
    visitor,
  ]);
  expect(here.locales).toEqual(["cs-CZ", "cs-CZ"]);
  expect(websiteBuilds).toBe(0);
});

test("an API whose installation is incomplete cannot access a customer", async () => {
  const preview = await open(
    { packs: { ada: [entryPack()] } },
    { incompleteApi: true }
  );
  expect(await loadOn(preview, "ada")).toEqual(unread);
  expect(preview.reads).toEqual([]);
  expect(preview.claims).toEqual([]);
  expect(websiteBuilds).toBe(0);
});

test("offers passes to a visitor without an active account, reading none", async () => {
  const preview = await open({
    packs: { leaving: [entryPack()], unverified: [entryPack()] },
  });
  expect(await loadOn(preview)).toEqual(visitor);
  expect(await loadOn(preview, "leaving")).toEqual(visitor);
  expect(await loadOn(preview, "unverified")).toEqual(visitor);
  expect(preview.reads).toEqual([]);
  expect(websiteBuilds).toBe(0);
});

test("treats a review account as the website's own form does", async () => {
  const preview = await open();
  expect(await loadOn(preview, "reviewer")).toEqual(visitor);
  expect(preview.reads).toContain("packs:reviewer");
});

test("makes a gift bookable once the sign-in's missed claim is recovered", async () => {
  const gift = entryPack({ giftIssuedAt: boughtAt });
  const unusable = entryPack({
    giftIssuedAt: boughtAt,
    giftPaymentIsUsable: false,
  });
  const preview = await open({
    packs: { gifted: [gift, unusable], ada: [gift] },
  });

  // Ada's session never recorded a verified sign-in, so it claims nothing.
  expect((await loadOn(preview, "ada")).bookingPasses.packs).toEqual([]);
  expect(preview.claims).toEqual([]);
  expect((await loadOn(preview, "gifted")).bookingPasses.packs).toEqual([
    bookable(gift),
  ]);
  expect(preview.claims).toEqual([
    {
      accountId: "gifted",
      signedInAt: Temporal.Instant.from(signedInAt.toISOString()).toString(),
    },
  ]);
});

test("marks only the days an Unlimited pass of the pack's tier covers", async () => {
  const covered = entryPack({ validUntil: day(4) });
  const other = entryPack({ tier: "reserved-desk" });
  const preview = await open({
    packs: { ada: [covered, other] },
    coverage: [
      { tier: "open-space", validFrom: day(-5), validUntil: day(1) },
      { tier: "open-space", validFrom: day(2), validUntil: day(9) },
    ],
  });
  expect((await loadOn(preview, "ada")).bookingPasses.packs).toEqual([
    { ...bookable(covered), unavailableDates: [day(0), day(2), day(3)] },
    bookable(other),
  ]);
});

test("gives a reopened reservation its own entry back, and only from the caller's pack", async () => {
  const reservationId = workspaceReservationIdSchema.make(crypto.randomUUID());
  const pack = entryPack({
    entriesLeft: 0,
    claimedDates: [day(1), day(2)],
    reservedEntryDates: { [reservationId]: day(1) },
  });
  const preview = await open({ packs: { ada: [pack] } });
  const restored = { passId: pack.id, reservationId };

  expect((await loadOn(preview, "ada")).bookingPasses).toEqual({
    packs: [],
    claimedDates: [day(1), day(2)],
  });
  expect((await loadOn(preview, "ada", restored)).bookingPasses).toEqual({
    packs: [{ ...bookable(pack), entriesLeft: 1 }],
    claimedDates: [day(2)],
  });
  expect((await loadOn(preview, "grace", restored)).bookingPasses).toEqual(
    noCoworkBookingPasses
  );
});

test("withholds pass offers but keeps packs when Unlimited passes can't be read", async () => {
  const pack = entryPack();
  const preview = await open({
    packs: { ada: [pack] },
    unreadable: "unlimited",
  });
  expect(await loadOn(preview, "ada")).toEqual({
    bookingPasses: { packs: [bookable(pack)], claimedDates: [] },
    passPurchaseOffered: false,
  });
});

test("withholds every pass when the paired API can't read or serve them", async () => {
  // The website's own records would answer, if anything asked it.
  website = await makeHost({
    packs: { [testCustomerSession.accountId]: [entryPack()] },
  });
  websiteAccount = requireVerifiedIdentity(testCustomerSession);
  const packs = { ada: [entryPack()] };
  for (const [ledger, options, failedRead] of [
    [{ packs, unreadable: "packs" }, {}, "packs:ada"],
    [{ packs, unreadable: "coverage" }, {}, "coverage:ada"],
    [{ packs }, { sessionReadFails: true }, undefined],
    [{ packs }, { olderApi: true }, undefined],
  ] as const) {
    const preview = await open(ledger, options);
    expect(await loadOn(preview, "ada")).toEqual(unread);
    expect(rpcCalls(preview)).toBe(1);
    if (failedRead) expect(preview.reads).toContain(failedRead);
    else expect(preview.reads).toEqual([]);
  }
  expect(websiteBuilds).toBe(0);
  expect(website.reads).toEqual([]);
});

test("reads nothing for an installed request that ended or lost its session", async () => {
  website = await makeHost({
    packs: { [testCustomerSession.accountId]: [entryPack()] },
  });
  websiteAccount = requireVerifiedIdentity(testCustomerSession);
  const preview = await open({ packs: { ada: [entryPack()] } });

  expect(
    await runInStalePreviewContinuation(preview, path, () => load("ada"))
  ).toEqual(unread);
  await runInInstalledPreview(preview, path, async () => {
    await preview.close();
    expect(await load("ada")).toEqual(unread);
  });
  expect(rpcCalls(preview)).toBe(0);
  expect(preview.reads).toEqual([]);
  expect(websiteBuilds).toBe(0);
});

test("keeps an ordinary website on its own database and session", async () => {
  const pack = entryPack();
  website = await makeHost({
    packs: { [testCustomerSession.accountId]: [pack] },
  });
  websiteAccount = requireVerifiedIdentity(testCustomerSession);
  const preview = await open({ packs: { ada: [entryPack()] } });

  expect(await load("ada")).toEqual({
    bookingPasses: { packs: [bookable(pack)], claimedDates: [] },
    passPurchaseOffered: true,
  });
  expect(websiteBuilds).toBe(2);
  expect(rpcCalls(preview)).toBe(0);
  expect(preview.reads).toEqual([]);
});
