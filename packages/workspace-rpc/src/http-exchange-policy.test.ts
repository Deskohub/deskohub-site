import { describe, expect, test } from "bun:test";
import { gatewayRequestBodyLimit } from "./edge-gateway";
import {
  forwardedExchangeRequestHeaders,
  forwardedExchangeResponseHeaders,
  httpExchangePolicies,
  interruptsOnDisconnect,
} from "./http-exchange-policy";

const session = "better-auth.session_token=synthetic-session";
const passkey = "better-auth.better-auth-passkey=synthetic-passkey";
const capability = `__Host-deskohub-reservation-access-${"a".repeat(43)}=synthetic`;
const callerCookie = [session, passkey, capability, "tracking=1"].join("; ");

describe("httpExchangePolicies", () => {
  test("keeps the Better Auth body cap at the gateway limit", () => {
    expect(httpExchangePolicies["better-auth"].bodyLimit).toBe(
      gatewayRequestBodyLimit
    );
  });

  test("allows only the methods each surface serves", () => {
    expect([...httpExchangePolicies["better-auth"].methods].sort()).toEqual([
      "GET",
      "HEAD",
      "POST",
    ]);
    expect(httpExchangePolicies["customer-api"].methods.has("OPTIONS")).toBe(
      false
    );
    expect([...httpExchangePolicies["agent-tools"].methods].sort()).toEqual([
      "DELETE",
      "GET",
      "POST",
    ]);
    expect(httpExchangePolicies["admin-api"].methods.size).toBe(7);
    expect([...httpExchangePolicies["web-mcp"].methods]).toEqual(["POST"]);
  });

  test("caps every surface body below the 16 MiB RPC frame", () => {
    for (const policy of Object.values(httpExchangePolicies)) {
      expect(policy.bodyLimit).toBeGreaterThan(0);
      expect(policy.bodyLimit).toBeLessThan(16 * 1024 * 1024);
    }
  });
});

describe("forwardedExchangeRequestHeaders", () => {
  test("only the customer API receives the current device consent revision, never an analytics ID", () => {
    const choice: [string, string] = ["x-deskohub-analytics-consent", "1234"];
    const headers = [
      choice,
      ["x-posthog-distinct-id", "workspace-account:synthetic"],
      ["x-posthog-session-id", "synthetic-session"],
      ["cookie", "cc_cookie=ignored; posthog=ignored"],
    ] as const;
    expect(forwardedExchangeRequestHeaders("customer-api", headers)).toEqual([
      choice,
    ]);
    for (const surface of ["web-mcp", "agent-tools", "admin-api"] as const) {
      expect(forwardedExchangeRequestHeaders(surface, headers)).toEqual([]);
    }
    expect(forwardedExchangeRequestHeaders("better-auth", [choice])).toEqual(
      []
    );
  });

  test("scopes Better Auth cookies and drops unlisted headers", () => {
    expect(
      forwardedExchangeRequestHeaders("better-auth", [
        ["Cookie", callerCookie],
        ["Content-Type", "application/json"],
        ["x-deskohub-auth-screening", "spoofed"],
        ["x-forwarded-host", "attacker.invalid"],
      ])
    ).toEqual([
      ["cookie", `${session}; ${passkey}`],
      ["content-type", "application/json"],
    ]);
  });

  test("keeps only the session cookie for the customer API", () => {
    expect(
      forwardedExchangeRequestHeaders("customer-api", [
        ["cookie", callerCookie],
        ["x-deskohub-client", "mobile"],
        ["x-deskohub-app-version", "1002003/4"],
        ["authorization", "Bearer synthetic"],
      ])
    ).toEqual([
      ["cookie", session],
      ["x-deskohub-client", "mobile"],
      ["x-deskohub-app-version", "1002003/4"],
    ]);
  });

  test("omits the cookie header when no cookie survives the scope", () => {
    expect(
      forwardedExchangeRequestHeaders("customer-api", [
        ["cookie", "tracking=1"],
      ])
    ).toEqual([]);
  });

  test("drops cookies for the admin API and agent tools", () => {
    for (const surface of ["admin-api", "agent-tools"] as const) {
      expect(
        forwardedExchangeRequestHeaders(surface, [
          ["cookie", callerCookie],
          ["authorization", "Bearer synthetic"],
        ])
      ).toEqual([["authorization", "Bearer synthetic"]]);
    }
  });

  test("forwards MCP parameter headers by prefix for agent tools only", () => {
    const headers = [
      ["mcp-session-id", "synthetic-session"],
      ["Mcp-Param-Location", "prague"],
      ["accept", "application/json, text/event-stream"],
    ] as const;
    expect(forwardedExchangeRequestHeaders("agent-tools", headers)).toEqual([
      ["mcp-session-id", "synthetic-session"],
      ["mcp-param-location", "prague"],
      ["accept", "application/json, text/event-stream"],
    ]);
    expect(forwardedExchangeRequestHeaders("admin-api", headers)).toEqual([
      ["accept", "application/json, text/event-stream"],
    ]);
  });

  test("scopes web MCP to the customer cookie and headers", () => {
    const headers = [
      ["Cookie", callerCookie],
      ["content-type", "application/json"],
      ["authorization", "Bearer synthetic"],
      ["mcp-session-id", "synthetic-session"],
    ] as const;
    const forwarded = forwardedExchangeRequestHeaders("web-mcp", headers);
    expect(forwarded).toEqual(
      forwardedExchangeRequestHeaders("customer-api", headers)
    );
    expect(forwarded.map(([name]) => name)).toEqual(["cookie", "content-type"]);
  });

  test("forwards admin CLI version headers", () => {
    expect(
      forwardedExchangeRequestHeaders("admin-api", [
        ["x-dhw-version", "1.2.3"],
        ["x-dhw-team-table", "1"],
      ])
    ).toEqual([
      ["x-dhw-version", "1.2.3"],
      ["x-dhw-team-table", "1"],
    ]);
  });
});

describe("forwardedExchangeResponseHeaders", () => {
  test("strips hop-by-hop headers and content-length", () => {
    const headers = new Headers([
      ["connection", "keep-alive"],
      ["content-length", "12"],
      ["keep-alive", "timeout=5"],
      ["transfer-encoding", "chunked"],
      ["upgrade", "h2c"],
      ["content-type", "text/plain"],
      ["cache-control", "no-store"],
      ["www-authenticate", "Bearer"],
    ]);
    expect(forwardedExchangeResponseHeaders(headers)).toEqual([
      ["cache-control", "no-store"],
      ["content-type", "text/plain"],
      ["www-authenticate", "Bearer"],
    ]);
  });

  test("keeps each set-cookie as its own entry", () => {
    const headers = new Headers();
    headers.append("set-cookie", "a=1; Path=/");
    headers.append("set-cookie", "b=2; Path=/; Expires=Thu, 01 Jan 2099");
    headers.append("location", "/next");
    expect(forwardedExchangeResponseHeaders(headers)).toEqual([
      ["location", "/next"],
      ["set-cookie", "a=1; Path=/"],
      ["set-cookie", "b=2; Path=/; Expires=Thu, 01 Jan 2099"],
    ]);
  });
});

describe("interruptsOnDisconnect", () => {
  test("lets started mutations finish outside agent tools", () => {
    for (const surface of [
      "better-auth",
      "customer-api",
      "admin-api",
    ] as const) {
      expect(interruptsOnDisconnect(surface, "GET")).toBe(true);
      expect(interruptsOnDisconnect(surface, "HEAD")).toBe(true);
      expect(interruptsOnDisconnect(surface, "POST")).toBe(false);
      expect(interruptsOnDisconnect(surface, "DELETE")).toBe(false);
    }
  });

  test("interrupts every agent tool call", () => {
    expect(interruptsOnDisconnect("agent-tools", "POST")).toBe(true);
    expect(interruptsOnDisconnect("agent-tools", "DELETE")).toBe(true);
  });
});
