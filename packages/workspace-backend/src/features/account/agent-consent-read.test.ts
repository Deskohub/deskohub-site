import { describe, expect, test } from "bun:test";
import {
  AccountAgentConsent,
  type AccountAgentConsentRequest,
  AccountPageRpcs,
  Caller,
  layerCallerContextClient,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { APIError } from "better-auth";
import { Effect, Layer, Schema } from "effect";
import { RpcSerialization, RpcTest } from "effect/rpc";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { forbidCheckoutNetwork } from "../checkout/checkout-payment-host.test-utils";
import { AccountPageRpcHandlers } from "./account-page-rpc-handlers";
import { readAgentConsent } from "./agent-consent-read";
import {
  agentClientId,
  caller,
  type HostOptions,
  installedHost as makeAgentHost,
  sessionCookie,
  signedIn,
  userOf,
} from "./agent-read.test-utils";
import { ContainerAccountReaders } from "./auth/container-auth";

forbidCheckoutNetwork();

const installedHost = (prNumber: number, options: HostOptions = {}) =>
  makeAgentHost(prNumber, {
    directory: { kind: "found", name: "Example Agent", host: "agent.example" },
    ...options,
  });

const agentConsentCodec = () => {
  const { codecFor } = Effect.runSync(
    RpcSerialization.RpcSerialization.pipe(
      Effect.provide(WorkspaceRpcSerialization)
    )
  );
  return codecFor(AccountAgentConsent);
};

const requestAgentConsent = (
  host: Awaited<ReturnType<typeof installedHost>>,
  who: typeof Caller.Service,
  payload: AccountAgentConsentRequest = {
    clientId: agentClientId,
    administration: false,
  }
) =>
  Effect.runPromise(
    RpcTest.makeClient(AccountPageRpcs).pipe(
      Effect.flatMap((client) => client["Account.agentConsent"](payload)),
      Effect.map((reply) => {
        const codec = agentConsentCodec();
        const encoded = Schema.encodeSync(codec)(reply);
        return {
          decoded: Schema.decodeUnknownSync(codec)(encoded),
          wireBytes: Schema.decodeUnknownSync(Schema.Uint8Array)(encoded),
        };
      }),
      Effect.result,
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountPageRpcHandlers,
          CallerContextLive,
          layerCallerContextClient(who)
        ).pipe(Layer.provide(host.layer))
      )
    )
  );

describe("Account.agentConsent", () => {
  test("returns only public display fields without DB or Dotypos queries when administration is not requested", async () => {
    const host = await installedHost(1971, { administratorLogins: ["ada"] });
    const result = await requestAgentConsent(host, signedIn("ada"), {
      clientId: agentClientId,
      administration: false,
    });

    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: {
            status: "found",
            client: { name: "Example Agent", host: "agent.example" },
          },
          administrator: false,
        },
      },
    });
    expect(host.sessionReads()).toBe(1);
    expect(host.directoryLookups).toEqual([agentClientId]);
    expect(host.database.statements).toEqual([]);
    expect(host.dotyposRequests).toEqual([]);
    expect(host.logged).toEqual([]);
    if (result._tag === "Success") {
      const wireText = Buffer.from(result.success.wireBytes).toString("utf8");
      expect(wireText).not.toContain(userOf("ada").email);
      expect(wireText).not.toContain(userOf("ada").id);
      expect(wireText).not.toContain(userOf("ada").name);
      expect(wireText).not.toContain(sessionCookie("ada"));
      expect(wireText).not.toContain("/oauth/client.json");
    }
  });

  test("omits host when the public client has no URL host", async () => {
    const host = await installedHost(1972, {
      directory: { kind: "found", name: "Named Assistant" },
    });
    const result = await requestAgentConsent(host, signedIn("ada"));

    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: { status: "found", client: { name: "Named Assistant" } },
          administrator: false,
        },
      },
    });
    if (
      result._tag === "Success" &&
      result.success.decoded.client.status === "found"
    ) {
      expect("host" in result.success.decoded.client.client).toBe(false);
    }
  });

  test("reads the current account's administrator grant from its own database only when requested", async () => {
    const host = await installedHost(1973, { administratorLogins: ["ada"] });

    const adminResult = await requestAgentConsent(host, signedIn("ada"), {
      clientId: agentClientId,
      administration: true,
    });
    expect(adminResult).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: {
            status: "found",
            client: { name: "Example Agent", host: "agent.example" },
          },
          administrator: true,
        },
      },
    });
    expect(
      host.database.statements.some((s) =>
        s.sql.includes('"account_role_grants"')
      )
    ).toBe(true);

    const customerResult = await requestAgentConsent(host, signedIn("grace"), {
      clientId: agentClientId,
      administration: true,
    });
    expect(customerResult).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: {
            status: "found",
            client: { name: "Example Agent", host: "agent.example" },
          },
          administrator: false,
        },
      },
    });
    expect(host.dotyposRequests).toEqual([]);
    expect(host.logged).toEqual([]);
  });

  test("never grants administration to a review account even if a grant row existed", async () => {
    const host = await installedHost(1974, {
      review: true,
      administratorLogins: ["reviewer"],
    });
    const result = await requestAgentConsent(host, signedIn("reviewer"), {
      clientId: agentClientId,
      administration: true,
    });

    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: {
            status: "found",
            client: { name: "Example Agent", host: "agent.example" },
          },
          administrator: false,
        },
      },
    });
    expect(host.database.statements).toEqual([]);
    expect(host.logged).toEqual([]);
  });

  test("reports missing, failing, or unconfigured host directory independently of the grant read", async () => {
    const missingHost = await installedHost(1975, {
      directory: { kind: "missing" },
      administratorLogins: ["ada"],
    });
    expect(
      await requestAgentConsent(missingHost, signedIn("ada"), {
        clientId: agentClientId,
        administration: true,
      })
    ).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: { status: "unknown" },
          administrator: true,
        },
      },
    });
    expect(missingHost.logged).toEqual([]);

    const unavailableDirHost = await installedHost(1976, {
      directory: { kind: "unavailable" },
    });
    expect(
      await requestAgentConsent(unavailableDirHost, signedIn("grace"), {
        clientId: agentClientId,
        administration: true,
      })
    ).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: { status: "unavailable" },
          administrator: false,
        },
      },
    });
    expect(unavailableDirHost.logged.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(unavailableDirHost.logged)).not.toContain(
      sessionCookie("grace")
    );
    expect(JSON.stringify(unavailableDirHost.logged)).not.toContain(
      userOf("grace").email
    );

    const unconfiguredReadersHost = await installedHost(1977, {
      directory: { kind: "unconfigured" },
    });
    expect(
      await requestAgentConsent(unconfiguredReadersHost, signedIn("grace"), {
        clientId: agentClientId,
        administration: true,
      })
    ).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: { status: "unavailable" },
          administrator: false,
        },
      },
    });
    expect(unconfiguredReadersHost.logged.length).toBeGreaterThanOrEqual(1);
  });

  test("reports an unavailable grant read independently without failing client lookup", async () => {
    const host = await installedHost(1978, { grantQueryFails: true });
    const result = await requestAgentConsent(host, signedIn("ada"), {
      clientId: agentClientId,
      administration: true,
    });

    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: {
            status: "found",
            client: { name: "Example Agent", host: "agent.example" },
          },
          administrator: "unavailable",
        },
      },
    });
    expect(host.logged.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(host.logged)).not.toContain(sessionCookie("ada"));
    expect(JSON.stringify(host.logged)).not.toContain(userOf("ada").email);

    // When administration is not requested, a failing grant table is never read.
    const noAdminHost = await installedHost(1979, { grantQueryFails: true });
    expect(
      await requestAgentConsent(noAdminHost, signedIn("ada"), {
        clientId: agentClientId,
        administration: false,
      })
    ).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: {
            status: "found",
            client: { name: "Example Agent", host: "agent.example" },
          },
          administrator: false,
        },
      },
    });
    expect(noAdminHost.database.statements).toEqual([]);
    expect(noAdminHost.logged).toEqual([]);
  });

  test.each([
    {
      name: "a guest without cookies",
      who: caller(),
      expectedReads: 0,
      expectedFailure: {
        _tag: "AccountAccessRefused",
        reason: "unauthenticated",
      },
    },
    {
      name: "a non-session cookie",
      who: caller({ cookie: "__Host-workspace-marketing-pending=1" }),
      expectedReads: 0,
      expectedFailure: {
        _tag: "AccountAccessRefused",
        reason: "unauthenticated",
      },
    },
    {
      name: "a stale session",
      who: signedIn("ada"),
      options: { stale: true },
      expectedReads: 1,
      expectedFailure: {
        _tag: "AccountAccessRefused",
        reason: "unauthenticated",
      },
    },
    {
      name: "a malformed session email",
      who: signedIn("ada"),
      options: { email: "not-an-email" },
      expectedReads: 1,
      expectedFailure: {
        _tag: "AccountAccessRefused",
        reason: "unauthenticated",
      },
    },
    {
      name: "an unverified email",
      who: signedIn("ada"),
      options: { emailVerified: false },
      expectedReads: 1,
      expectedFailure: {
        _tag: "AccountAccessRefused",
        reason: "unverified-email",
      },
    },
    {
      name: "a deletion-pending account",
      who: signedIn("ada"),
      options: { deletionRequested: true },
      expectedReads: 1,
      expectedFailure: {
        _tag: "AccountAccessRefused",
        reason: "link-required",
        linkReason: "deletion-requested",
      },
    },
  ])(
    "refuses $name before touching the directory or administrator grants",
    async ({ who, options, expectedReads, expectedFailure }) => {
      const host = await installedHost(1980, {
        ...options,
        administratorLogins: ["ada"],
      });
      expect(
        await requestAgentConsent(host, who, {
          clientId: agentClientId,
          administration: true,
        })
      ).toMatchObject({
        _tag: "Failure",
        failure: expectedFailure,
      });
      expect(host.sessionReads()).toBe(expectedReads);
      expect(host.directoryLookups).toEqual([]);
      expect(host.database.statements).toEqual([]);
      expect(host.logged).toEqual([]);
    }
  );

  test.each([
    {
      name: "a throwing session read",
      options: { sessionFailure: new Error("Synthetic session outage") },
    },
    {
      name: "a denied Better Auth APIError",
      options: {
        sessionFailure: new APIError("FORBIDDEN", { code: "DENIED" }),
      },
    },
    {
      name: "a failing review account lookup",
      options: { reviewFails: true },
    },
    {
      name: "a missing session authority",
      options: { omitAuthority: true },
    },
  ])(
    "fails with AccountAccessRefused(unavailable) on $name before touching directory or DB",
    async ({ options }) => {
      const host = await installedHost(1981, {
        ...options,
        administratorLogins: ["ada"],
      });
      expect(
        await requestAgentConsent(host, signedIn("ada"), {
          clientId: agentClientId,
          administration: true,
        })
      ).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AccountAccessRefused", reason: "unavailable" },
      });
      expect(host.directoryLookups).toEqual([]);
      expect(host.database.statements).toEqual([]);
      expect(host.logged.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(host.logged)).not.toContain(sessionCookie("ada"));
      expect(JSON.stringify(host.logged)).not.toContain(userOf("ada").email);
    }
  );

  test("fails readAgentConsent directly when Caller carries no resolved session", async () => {
    const database = await makeRecordingWorkspaceDatabase(() => []);
    const result = await Effect.runPromise(
      Effect.result(
        readAgentConsent({ clientId: agentClientId, administration: true })
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            Layer.succeed(ContainerAccountReaders, null),
            Layer.succeed(Caller, caller())
          )
        )
      )
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerAuthenticationUnavailable" },
    });
    expect(database.statements).toEqual([]);
  });

  test.each([
    ["ordinary host", { role: "ordinary" }],
    ["worker", { role: "tasks-worker" }],
    ["wrong PR settings", { runtimePr: 1989 }],
    ["missing customer provider", { dotypos: false }],
  ] as const)(
    "refuses %s in RequireAccountPageHost before reading session, directory, or DB",
    async (_, options) => {
      const host = await installedHost(1982, {
        ...options,
        administratorLogins: ["ada"],
        sessionFailure: new Error("Unexpected session read on unverified host"),
      });
      expect(
        await requestAgentConsent(host, signedIn("ada"), {
          clientId: agentClientId,
          administration: true,
        })
      ).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AccountAccessRefused", reason: "unavailable" },
      });
      expect(host.sessionReads()).toBe(0);
      expect(host.directoryLookups).toEqual([]);
      expect(host.database.statements).toEqual([]);
      expect(host.dotyposRequests).toEqual([]);
    }
  );

  test("isolates concurrent callers and forgets the preceding session across requests", async () => {
    const host = await installedHost(1983, {
      administratorLogins: ["ada"],
      deletionRequestedByLogin: { ada: false, grace: false, lin: true },
    });

    const [ada, grace, lin, guest] = await Promise.all([
      requestAgentConsent(host, signedIn("ada"), {
        clientId: agentClientId,
        administration: true,
      }),
      requestAgentConsent(host, signedIn("grace"), {
        clientId: agentClientId,
        administration: true,
      }),
      requestAgentConsent(host, signedIn("lin"), {
        clientId: agentClientId,
        administration: true,
      }),
      requestAgentConsent(host, caller(), {
        clientId: agentClientId,
        administration: true,
      }),
    ]);

    expect(ada).toMatchObject({
      _tag: "Success",
      success: { decoded: { administrator: true } },
    });
    expect(grace).toMatchObject({
      _tag: "Success",
      success: { decoded: { administrator: false } },
    });
    expect(lin).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "AccountAccessRefused",
        reason: "link-required",
        linkReason: "deletion-requested",
      },
    });
    expect(guest).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AccountAccessRefused", reason: "unauthenticated" },
    });

    expect(
      await requestAgentConsent(host, caller(), {
        clientId: agentClientId,
        administration: true,
      })
    ).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AccountAccessRefused", reason: "unauthenticated" },
    });
  });
});
