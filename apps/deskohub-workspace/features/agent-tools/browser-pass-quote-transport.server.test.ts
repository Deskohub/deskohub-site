import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { AgentToolAdmission as Admission } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-admission.service";
import type { AnonymousCaller } from "@deskohub/workspace-rpc";
import {
  WebMcpCustomerUnauthorized,
  WebMcpPassesClosed,
  type WebMcpPrepareQuoteRequest,
  WebMcpUnavailable,
} from "@deskohub/workspace-rpc/web-mcp";
import { ConfigProvider, Effect, Layer, type Schema } from "effect";

const quote = {
  family: "cowork",
  total: { amount: 0, currency: "CZK" },
  regular_price: { amount: 290, currency: "CZK" },
  discount: { amount: 0, currency: "CZK" },
  quoted_at: "2026-06-10T08:00:00Z",
  note: "Synthetic note",
  reservation_url: "https://workspace.example.test/reservation?pass=synthetic",
  advertised_price_token: "synthetic.iv.ciphertext.tag",
};

type FirewallVerdict = {
  readonly rateLimited: boolean;
  readonly error?: "blocked";
};
let firewall: FirewallVerdict = { rateLimited: false };
const checkRateLimit = mock(async () => firewall);
mock.module("@vercel/firewall", () => ({ checkRateLimit }));

let passesOpen = true;
const passesGate = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
mock.module("@/features/passes/backend/cowork-passes-release-gate", () => ({
  ...passesGate,
  CoworkPassesReleaseGateForRun: Layer.succeed(
    passesGate.CoworkPassesReleaseGate,
    {
      isOpen: Effect.sync(() => passesOpen),
      decision: Effect.sync(() => passesOpen),
    }
  ),
}));
const overnightGate = await import(
  "@/features/reservation/backend/overnight-stay-release-gate"
);
class DecidedOvernightStayReleaseGate extends overnightGate.OvernightStayReleaseGate {
  static override readonly Live =
    overnightGate.OvernightStayReleaseGate.fromDecision(false);
}
mock.module(
  "@/features/reservation/backend/overnight-stay-release-gate",
  () => ({
    ...overnightGate,
    OvernightStayReleaseGate: DecidedOvernightStayReleaseGate,
  })
);

const preparation = await import(
  "@deskohub/workspace-backend/features/agent-tools/browser-pass-preparation"
);
const accountId = "synthetic-web-mcp-holder";
const prepareLocal = mock((_input: Schema.Json, _accountId: string) =>
  Effect.succeed({ _tag: "Quoted" as const, quote })
);
mock.module(
  "@deskohub/workspace-backend/features/agent-tools/browser-pass-preparation",
  () => ({ ...preparation, prepareBrowserPassQuote: prepareLocal })
);

const { AgentToolFirewallAdmission } = await import(
  "./agent-tool-firewall-admission"
);
const passRequest = await import("./browser-pass-request");
mock.module("./browser-pass-request", () => ({
  ...passRequest,
  serveBrowserPassRequest: (
    request: Request,
    serve: (id: string) => Effect.Effect<Response, unknown, Admission>
  ) => {
    const refusal = passRequest.screenBrowserPassRequest(request);
    return refusal
      ? Effect.succeed(passRequest.withoutStoring(refusal))
      : serve(accountId).pipe(
          Effect.map(passRequest.withoutStoring),
          Effect.provide(AgentToolFirewallAdmission)
        );
  },
}));

type RemoteOutcome = Effect.Effect<
  | { readonly _tag: "Quoted"; readonly quote: typeof quote }
  | {
      readonly _tag: "Refused";
      readonly error: { readonly code: string; readonly message: string };
    },
  WebMcpPassesClosed | WebMcpCustomerUnauthorized | WebMcpUnavailable
>;
let remoteOutcome: RemoteOutcome = Effect.succeed({
  _tag: "Quoted",
  quote,
});
const webMcpPrepareQuote = mock(
  (_payload: typeof WebMcpPrepareQuoteRequest.Type) => remoteOutcome
);
const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
const remote = mock(
  (
    _caller: AnonymousCaller,
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    use: (client: {
      webMcpPrepareQuote: typeof webMcpPrepareQuote;
    }) => RemoteOutcome
  ) => use({ webMcpPrepareQuote })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { prepareBrowserPassQuoteWithTransport } = await import(
  "./browser-pass-quote-transport.server"
);

const endpoint = "https://workspace.deskohub.cz/api/mcp/web/prepare-quote";
const input = { family: "cowork", locale: "cs-CZ", pass_id: "synthetic" };
const formRequest = (headers: Record<string, string> = {}) =>
  new Request(endpoint, {
    method: "POST",
    headers: {
      origin: "https://workspace.deskohub.cz",
      "content-type": "application/json",
      cookie: "better-auth.session_token=synthetic; unrelated=dropped",
      ...headers,
    },
    body: JSON.stringify(input),
  });

const prepare = (setting: string | undefined, request = formRequest()) =>
  Effect.runPromise(
    prepareBrowserPassQuoteWithTransport(request).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            ...(setting && { WORKSPACE_WEB_MCP_TRANSPORT: setting }),
          })
        )
      )
    )
  );

beforeEach(() => {
  firewall = { rateLimited: false };
  passesOpen = true;
  checkRateLimit.mockClear();
  remoteOutcome = Effect.succeed({ _tag: "Quoted", quote });
  prepareLocal.mockClear();
  remote.mockClear();
  webMcpPrepareQuote.mockClear();
});

test.each([
  { setting: undefined, expected: "local" },
  { setting: "local", expected: "local" },
  { setting: "rpc", expected: "rpc" },
])(
  "dispatches quote preparation to $expected for $setting",
  async ({ setting, expected }) => {
    const response = await prepare(setting);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ quote });
    if (expected === "local") {
      expect(prepareLocal).toHaveBeenCalledWith(input, accountId);
      expect(remote).not.toHaveBeenCalled();
    } else {
      expect(prepareLocal).not.toHaveBeenCalled();
      expect(remote).toHaveBeenCalledWith(
        expect.objectContaining({
          locale: "cs-CZ",
          cookie: "better-auth.session_token=synthetic",
        }),
        undefined,
        expect.any(Function)
      );
      expect(webMcpPrepareQuote).toHaveBeenCalledWith({
        input,
        release: { coworkPasses: true, overnight: false },
      });
    }
  }
);

describe("over RPC", () => {
  test("answers a backend refusal as the tool's error result", async () => {
    const error = { code: "rate_limited", message: "Synthetic refusal" };
    remoteOutcome = Effect.succeed({ _tag: "Refused", error });

    const response = await prepare("rpc");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ error });
  });

  test.each([
    { failure: new WebMcpPassesClosed(), status: 404 },
    { failure: new WebMcpCustomerUnauthorized(), status: 401 },
    { failure: new WebMcpUnavailable(), status: 503 },
  ])(
    "answers $failure._tag with an empty $status",
    async ({ failure, status }) => {
      remoteOutcome = Effect.fail(failure);

      const response = await prepare("rpc");

      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
  );

  test("closed pass funding answers 404 before the firewall counts the call", async () => {
    passesOpen = false;

    const response = await prepare("rpc");

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
  });

  test("refuses a call the firewall limits before calling the backend", async () => {
    firewall = { rateLimited: true };

    const response = await prepare("rpc");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      error: expect.objectContaining({ code: "rate_limited" }),
    });
    expect(remote).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: "another origin",
      headers: { origin: "https://attacker.example" },
      status: 403,
    },
    {
      name: "a bearer token",
      headers: { authorization: "Bearer synthetic" },
      status: 403,
    },
    {
      name: "a plain-text body",
      headers: { "content-type": "text/plain" },
      status: 415,
    },
  ])("refuses $name at the edge", async ({ headers, status }) => {
    const response = await prepare("rpc", formRequest(headers));

    expect(response.status).toBe(status);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
  });
});
