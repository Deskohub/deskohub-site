import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministratorAccountNotFound,
  AdministratorReviewAccount,
  type AdministratorRosterEntry,
  AdministratorRosterUnavailable,
  AdministratorSelfRevocation,
  BackendUnavailable,
  CallerAuthenticationUnavailable,
  CallerForbidden,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type RosterClient = Pick<
  RpcClient,
  "listAdministrators" | "grantAdministrator" | "revokeAdministrator"
>;
type RosterEntry = typeof AdministratorRosterEntry.Type;

const actorId = customerAccountIdSchema.make("synthetic-actor");
const otherId = customerAccountIdSchema.make("synthetic-other");
const thirdId = customerAccountIdSchema.make("synthetic-third");
const actorEmail = testEmailAddress("roster-transport-actor");
const otherEmail = testEmailAddress("roster-transport-other");
const thirdEmail = testEmailAddress("roster-transport-third");
const grantedEmail = testEmailAddress("roster-transport-granted");

const makeEntry = (
  overrides: Partial<RosterEntry> & Pick<RosterEntry, "accountId" | "email">
): RosterEntry => ({
  grantedBy: null,
  grantedAt: "2026-11-01T10:00:00Z",
  ...overrides,
});

const withRawMarker = (
  entry: RosterEntry,
  value: string | number | null | undefined
): RosterEntry => {
  const copy = { ...entry };
  Object.defineProperty(copy, "isCurrentAccount", {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
  return copy;
};

const list = mock<RosterClient["listAdministrators"]>(() =>
  Effect.succeed([
    makeEntry({
      accountId: actorId,
      email: actorEmail,
    }),
  ])
);
const grant = mock<RosterClient["grantAdministrator"]>(({ email }) =>
  Effect.succeed({ result: { changed: true, email }, invalidated: [] })
);
const revoke = mock<RosterClient["revokeAdministrator"]>(() =>
  Effect.succeed({ result: { changed: true }, invalidated: [] })
);
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: RosterClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      listAdministrators: list,
      grantAdministrator: grant,
      revokeAdministrator: revoke,
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const {
  grantAdministrator,
  grantAdministratorRemotely,
  listAdministrators,
  listInstalledAdministrators,
  revokeAdministrator,
  revokeAdministratorRemotely,
} = await import("./administrator-roster-transport.server");
const { AdministratorRoster } = await import("./administrator-roster.service");
const { CurrentAdministrator } = await import("./current-administrator");

const localRoster = mock(() => Effect.succeed([]));

/** Remote calls never reach the local roster, so it only records a call. */
const withRequest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            WORKSPACE_ADMIN_TRANSPORT: "rpc",
          })
        ),
        Layer.mock(AdministratorRoster)({
          list: Effect.suspend(localRoster),
        }),
        Layer.succeed(CurrentAdministrator, {
          accountId: actorId,
          email: actorEmail,
        })
      )
    )
  );

beforeEach(() => {
  list.mockClear();
  grant.mockClear();
  revoke.mockClear();
  remote.mockClear();
  localRoster.mockClear();
});

describe("ordinary manually bound administrator roster RPC transport", () => {
  test("lists the roster remotely with instants decoded when markers are absent", async () => {
    const grants = await Effect.runPromise(
      withRequest(listAdministrators("cs-CZ"))
    );
    expect(grants).toHaveLength(1);
    expect(grants[0]?.grantedAt.equals("2026-11-01T10:00:00Z")).toBe(true);
    expect(Object.hasOwn(grants[0] ?? {}, "isCurrentAccount")).toBe(false);
    expect(localRoster).not.toHaveBeenCalled();
  });

  test("strips isCurrentAccount markers from ordinary remote list grants", async () => {
    list.mockImplementationOnce(() =>
      Effect.succeed([
        makeEntry({
          accountId: actorId,
          email: actorEmail,
          isCurrentAccount: true,
        }),
        makeEntry({
          accountId: otherId,
          email: otherEmail,
          grantedBy: { accountId: actorId, email: actorEmail },
          grantedAt: "2026-11-02T12:00:00Z",
          isCurrentAccount: false,
        }),
      ])
    );

    const grants = await Effect.runPromise(
      withRequest(listAdministrators("en-US"))
    );

    expect(grants).toHaveLength(2);
    expect(grants[0]).toEqual({
      accountId: actorId,
      email: actorEmail,
      grantedBy: null,
      grantedAt: Temporal.Instant.from("2026-11-01T10:00:00Z"),
    });
    expect(grants[1]).toEqual({
      accountId: otherId,
      email: otherEmail,
      grantedBy: { accountId: actorId, email: actorEmail },
      grantedAt: Temporal.Instant.from("2026-11-02T12:00:00Z"),
    });
    for (const entry of grants) {
      expect(Object.hasOwn(entry, "isCurrentAccount")).toBe(false);
    }
  });

  test("grants remotely without naming the actor in the payload", async () => {
    const result = await Effect.runPromise(
      withRequest(grantAdministrator("cs-CZ", grantedEmail))
    );
    expect(result).toEqual({ changed: true, email: grantedEmail });
    expect(grant).toHaveBeenCalledWith({ email: grantedEmail });
  });

  test("reads remote refusals as the roster's own errors", async () => {
    grant.mockImplementationOnce(() =>
      Effect.fail(new AdministratorAccountNotFound())
    );
    const missing = await Effect.runPromise(
      Effect.flip(withRequest(grantAdministrator("cs-CZ", grantedEmail)))
    );
    expect(missing._tag).toBe("AdministratorAccountNotFoundError");

    grant.mockImplementationOnce(() =>
      Effect.fail(new AdministratorReviewAccount())
    );
    const review = await Effect.runPromise(
      Effect.flip(withRequest(grantAdministrator("cs-CZ", grantedEmail)))
    );
    expect(review._tag).toBe("AdministratorReviewAccountError");

    revoke.mockImplementationOnce(() =>
      Effect.fail(new AdministratorSelfRevocation())
    );
    const self = await Effect.runPromise(
      Effect.flip(withRequest(revokeAdministrator("cs-CZ", actorId)))
    );
    expect(self._tag).toBe("AdministratorSelfRevocationError");

    revoke.mockImplementationOnce(() =>
      Effect.fail(new AdministratorRosterUnavailable())
    );
    const unavailable = await Effect.runPromise(
      Effect.flip(withRequest(revokeAdministrator("cs-CZ", otherId)))
    );
    expect(unavailable._tag).toBe("AdministratorRosterUnavailable");
  });
});

describe("listInstalledAdministrators", () => {
  const clientFor = (
    answer: ReturnType<RosterClient["listAdministrators"]>
  ): Pick<RosterClient, "listAdministrators"> => ({
    listAdministrators: () => answer,
  });

  test("resolves actorAccountId from a single marked entry without constructing an actor or leaking markers", async () => {
    const result = await Effect.runPromise(
      listInstalledAdministrators(
        clientFor(
          Effect.succeed([
            makeEntry({
              accountId: actorId,
              email: actorEmail,
              isCurrentAccount: true,
            }),
          ])
        )
      )
    );

    expect(result).toEqual({
      actorAccountId: actorId,
      grants: [
        {
          accountId: actorId,
          email: actorEmail,
          grantedBy: null,
          grantedAt: Temporal.Instant.from("2026-11-01T10:00:00Z"),
        },
      ],
    });
    expect(Object.hasOwn(result, "actor")).toBe(false);
    expect(Object.hasOwn(result.grants[0] ?? {}, "isCurrentAccount")).toBe(
      false
    );
  });

  test("resolves actorAccountId among multiple administrators and preserves grant order and granters", async () => {
    const result = await Effect.runPromise(
      listInstalledAdministrators(
        clientFor(
          Effect.succeed([
            makeEntry({
              accountId: otherId,
              email: otherEmail,
              grantedBy: null,
              grantedAt: "2026-10-01T08:00:00Z",
              isCurrentAccount: false,
            }),
            makeEntry({
              accountId: actorId,
              email: actorEmail,
              grantedBy: { accountId: otherId, email: otherEmail },
              grantedAt: "2026-10-02T09:30:00Z",
              isCurrentAccount: true,
            }),
            makeEntry({
              accountId: thirdId,
              email: thirdEmail,
              grantedBy: { accountId: actorId, email: actorEmail },
              grantedAt: "2026-10-03T11:15:00Z",
              isCurrentAccount: false,
            }),
          ])
        )
      )
    );

    expect(result.actorAccountId).toBe(actorId);
    expect(result.grants).toEqual([
      {
        accountId: otherId,
        email: otherEmail,
        grantedBy: null,
        grantedAt: Temporal.Instant.from("2026-10-01T08:00:00Z"),
      },
      {
        accountId: actorId,
        email: actorEmail,
        grantedBy: { accountId: otherId, email: otherEmail },
        grantedAt: Temporal.Instant.from("2026-10-02T09:30:00Z"),
      },
      {
        accountId: thirdId,
        email: thirdEmail,
        grantedBy: { accountId: actorId, email: actorEmail },
        grantedAt: Temporal.Instant.from("2026-10-03T11:15:00Z"),
      },
    ]);
    for (const grantEntry of result.grants) {
      expect(Object.hasOwn(grantEntry, "isCurrentAccount")).toBe(false);
    }
  });

  const original = makeEntry({ accountId: actorId, email: actorEmail });
  const legacy = makeEntry({ accountId: otherId, email: otherEmail });
  const current = { ...original, isCurrentAccount: true };
  const unmarked = { ...original, isCurrentAccount: false };
  const secondCurrent = { ...legacy, isCurrentAccount: true };
  const other = { ...legacy, isCurrentAccount: false };
  const malformedCases: ReadonlyArray<
    readonly [string, () => ReadonlyArray<RosterEntry>]
  > = [
    ["empty roster", () => []],
    ["all entries marked false", () => [unmarked, other]],
    ["multiple entries marked true", () => [current, secondCurrent]],
    ["all entries missing isCurrentAccount", () => [original, legacy]],
    [
      "one entry missing isCurrentAccount while another is true",
      () => [current, legacy],
    ],
    [
      "explicit undefined isCurrentAccount marker",
      () => [current, withRawMarker(legacy, undefined)],
    ],
    [
      "non-boolean string isCurrentAccount marker",
      () => [withRawMarker(original, "true")],
    ],
    [
      "non-boolean numeric isCurrentAccount marker",
      () => [withRawMarker(original, 1), withRawMarker(legacy, 0)],
    ],
    [
      "null isCurrentAccount marker alongside a true entry",
      () => [current, withRawMarker(legacy, null)],
    ],
    [
      "prototype-inherited isCurrentAccount marker",
      () => [
        Object.assign(Object.create({ isCurrentAccount: true }), original),
      ],
    ],
    [
      "duplicate accountId with true then false markers",
      () => [current, unmarked],
    ],
    [
      "duplicate accountId with false then true markers",
      () => [unmarked, current],
    ],
    ["duplicate accountId with both true markers", () => [current, current]],
    [
      "duplicate accountId with both false markers alongside another true entry",
      () => [current, other, other],
    ],
  ];

  test.each(malformedCases)(
    "fails closed without sensitive diagnostics for %s",
    async (_label, entries) => {
      const error = await Effect.runPromise(
        Effect.flip(
          listInstalledAdministrators(clientFor(Effect.succeed(entries())))
        )
      );

      expect(error).toEqual(new BackendUnavailable({ reason: "protocol" }));
      const serialized = `${String(error)} ${JSON.stringify(error)}`;
      expect(serialized).not.toContain(actorId);
      expect(serialized).not.toContain(otherId);
      expect(serialized).not.toContain(actorEmail);
      expect(serialized).not.toContain(otherEmail);
    }
  );

  test.each([
    ["CallerUnauthenticated", new CallerUnauthenticated()],
    ["CallerForbidden", new CallerForbidden()],
    ["CallerAuthenticationUnavailable", new CallerAuthenticationUnavailable()],
    ["AdministratorRosterUnavailable", new AdministratorRosterUnavailable()],
    ["BackendUnavailable", new BackendUnavailable({ reason: "transport" })],
  ] as const)(
    "propagates authenticated RPC failure %s unchanged",
    async (_label, failure) => {
      const error = await Effect.runPromise(
        Effect.flip(
          listInstalledAdministrators(clientFor(Effect.fail(failure)))
        )
      );

      expect(error).toEqual(failure);
    }
  );
});

const boundaryFailures = [
  new CallerUnauthenticated(),
  new CallerForbidden(),
  new CallerAuthenticationUnavailable(),
  new AdministratorRosterUnavailable(),
  new BackendUnavailable({ reason: "transport" }),
] as const;

describe("grantAdministratorRemotely", () => {
  test.each([true, false])(
    "sends only the email and returns the grant result (changed: %p)",
    async (changed) => {
      const payloads: Array<{ readonly email: string }> = [];
      const client: Pick<RosterClient, "grantAdministrator"> = {
        grantAdministrator: (payload) => {
          payloads.push(payload);
          return Effect.succeed({
            result: { changed, email: payload.email },
            invalidated: [],
          });
        },
      };

      const result = await Effect.runPromise(
        grantAdministratorRemotely(client, grantedEmail)
      );

      expect(result).toEqual({ changed, email: grantedEmail });
      expect(payloads).toEqual([{ email: grantedEmail }]);
    }
  );

  test("maps domain refusals and preserves RPC boundary failures", async () => {
    const missing = await Effect.runPromise(
      Effect.flip(
        grantAdministratorRemotely(
          {
            grantAdministrator: () =>
              Effect.fail(new AdministratorAccountNotFound()),
          },
          grantedEmail
        )
      )
    );
    expect(missing._tag).toBe("AdministratorAccountNotFoundError");

    const review = await Effect.runPromise(
      Effect.flip(
        grantAdministratorRemotely(
          {
            grantAdministrator: () =>
              Effect.fail(new AdministratorReviewAccount()),
          },
          grantedEmail
        )
      )
    );
    expect(review._tag).toBe("AdministratorReviewAccountError");

    for (const failure of boundaryFailures) {
      const error = await Effect.runPromise(
        Effect.flip(
          grantAdministratorRemotely(
            { grantAdministrator: () => Effect.fail(failure) },
            grantedEmail
          )
        )
      );
      expect(error).toEqual(failure);
    }
  });
});

describe("revokeAdministratorRemotely", () => {
  test.each([true, false])(
    "sends only the accountId and returns the revoke result (changed: %p)",
    async (changed) => {
      const payloads: Array<{ readonly accountId: typeof otherId }> = [];
      const client: Pick<RosterClient, "revokeAdministrator"> = {
        revokeAdministrator: (payload) => {
          payloads.push(payload);
          return Effect.succeed({
            result: { changed },
            invalidated: [],
          });
        },
      };

      const result = await Effect.runPromise(
        revokeAdministratorRemotely(client, otherId)
      );

      expect(result).toEqual({ changed });
      expect(payloads).toEqual([{ accountId: otherId }]);
    }
  );

  test("maps self-revocation and preserves RPC boundary failures", async () => {
    const self = await Effect.runPromise(
      Effect.flip(
        revokeAdministratorRemotely(
          {
            revokeAdministrator: () =>
              Effect.fail(new AdministratorSelfRevocation()),
          },
          actorId
        )
      )
    );
    expect(self._tag).toBe("AdministratorSelfRevocationError");

    for (const failure of boundaryFailures) {
      const error = await Effect.runPromise(
        Effect.flip(
          revokeAdministratorRemotely(
            { revokeAdministrator: () => Effect.fail(failure) },
            otherId
          )
        )
      );
      expect(error).toEqual(failure);
    }
  });
});
