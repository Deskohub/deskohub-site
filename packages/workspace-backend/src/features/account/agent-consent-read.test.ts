import { describe, expect, test } from "bun:test";
import {
  AccountAgentConsent,
  type AccountAgentConsentRequest,
  AccountPageRpcs,
  Caller,
  layerCallerContextClient,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { APIError, betterAuth } from "better-auth";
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

import { makeCustomerAgentAuthorizationPlugins } from "./auth/customer-agent-authorization-server";
import { CustomerAgentClientDirectory } from "./backend/auth/customer-agent-client-directory.service";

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

const expectOneClientRead = (
  host: Awaited<ReturnType<typeof installedHost>>
) => {
  expect(host.database.statements).toHaveLength(1);
  const statement = host.database.statements[0]?.sql;
  expect(statement).toMatch(/^select .*"oauth_client"/i);
  expect(statement).not.toContain("account_role_grants");
  expect(statement).not.toContain("client_secret");
};
describe("Account.agentConsent", () => {
  test("reads only stored public client metadata when administration is not requested", async () => {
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
    expectOneClientRead(host);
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
    const result = await requestAgentConsent(host, signedIn("ada"), {
      clientId: "local-agent",
      administration: false,
    });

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
    expectOneClientRead(host);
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
    expectOneClientRead(noAdminHost);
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

  test("reads the caller's own consent inputs on an ordinary host", async () => {
    const host = await installedHost(1984, {
      role: "ordinary",
      administratorLogins: ["ada"],
      deletionRequestedByLogin: { lin: true },
    });
    const ask = (who: typeof Caller.Service) =>
      requestAgentConsent(host, who, {
        clientId: agentClientId,
        administration: true,
      });
    const client = {
      status: "found",
      client: { name: "Example Agent", host: "agent.example" },
    };
    expect(await ask(signedIn("ada"))).toMatchObject({
      _tag: "Success",
      success: { decoded: { client, administrator: true } },
    });
    expect(await ask(signedIn("grace"))).toMatchObject({
      _tag: "Success",
      success: { decoded: { client, administrator: false } },
    });
    expect(await ask(signedIn("lin"))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "link-required", linkReason: "deletion-requested" },
    });
    expect(await ask(caller())).toMatchObject({
      _tag: "Failure",
      failure: { reason: "unauthenticated" },
    });
    expect(host.dotyposRequests).toEqual([]);
  });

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
    [
      "task publication without providers",
      { role: "ordinary", taskPublicationOnly: true },
    ],
    ["worker", { role: "tasks-worker" }],
    ["wrong PR settings", { runtimePr: 1989 }],
    ["missing customer provider", { dotypos: false }],
  ] as const)(
    "refuses %s before reading session, directory, or DB",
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

test.each(["missing", "stale"] as const)(
  "reading a %s URL client never resolves or saves its metadata",
  async (state) => {
    let requests = 0;
    const auth = betterAuth({
      baseURL: "https://site.example",
      secret: crypto.randomUUID(),
      logger: { disabled: true },
      plugins: [
        ...makeCustomerAgentAuthorizationPlugins({
          resource: "https://site.example/api/mcp",
          clientMetadataTransport: async () => {
            requests += 1;
            return Response.json({
              client_id: agentClientId,
              client_name: "Synthetic",
              redirect_uris: ["https://agent.example/return"],
              token_endpoint_auth_method: "none",
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
            });
          },
        }),
      ],
    });
    const { adapter } = await auth.$context;
    const model = "oauthClient";
    if (state === "stale") {
      await adapter.create({
        model,
        data: {
          clientId: agentClientId,
          clientDiscoveryId: "cimd",
          name: "Old name",
          redirectUris: ["https://agent.example/return"],
          disabled: false,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        },
      });
    }
    const before = structuredClone(await adapter.findMany({ model }));
    expect(before).toHaveLength(state === "missing" ? 0 : 1);
    const resolvingDirectory = Effect.runSync(
      CustomerAgentClientDirectory.pipe(
        Effect.provide(
          CustomerAgentClientDirectory.fromAuthority({
            findPublicClient: (clientId) =>
              auth.api.findCustomerAgentClient({
                body: { clientId },
                headers: new Headers({ host: "site.example" }),
              }),
          })
        )
      )
    );
    const readers = ContainerAccountReaders.fromAuthority(
      { listPasskeys: async () => [], getOAuthConsents: async () => [] },
      resolvingDirectory
    );
    const host = await installedHost(1971, { directory: { kind: "missing" } });
    const result = await requestAgentConsent(
      {
        ...host,
        layer: Layer.merge(
          host.layer,
          Layer.succeed(ContainerAccountReaders, readers)
        ),
      },
      signedIn("ada")
    );
    expect(requests).toBe(0);
    expect(await adapter.findMany({ model })).toEqual(before);
    expect(result).toMatchObject({
      _tag: "Success",
      success: {
        decoded: {
          client: { status: "unknown" },
          administrator: false,
        },
      },
    });
  }
);
