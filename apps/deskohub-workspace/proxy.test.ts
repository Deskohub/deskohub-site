import { beforeEach, describe, expect, mock, test } from "bun:test";
import assert from "node:assert/strict";
import { createReservationAccessToken } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token";
import { Effect } from "effect";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { localeCookieName, locales } from "@/features/i18n/routing";
import { orderIdSchema } from "@/features/order";
import {
  createUnlimitedAccessUrl,
  getUnlimitedAccessCookieName,
  openUnlimitedAccessCookie,
} from "@/features/passes/backend/unlimited-access-capability";
import { unlimitedAccessTokenQueryParam } from "@/features/passes/unlimited-access";
import { indexNowKeyPathname } from "@/features/public-pages";
import { referralCodeCookieName } from "@/features/referrals/referral-code-cookie";
import { getReservationAccessCookieName } from "@/features/reservation/backend/reservation-access-cookie";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationAccessTokenQueryParam } from "@/features/reservation/reservation-access-token";
import { runCommand } from "@/scripts/shared/command";
import type { AgentPageRequest } from "@/shared/backend/agent-traffic/agent-page-request";
import {
  containerProductionSettings,
  vercelProductionSettings,
} from "@/shared/testing/production-settings.test-utils";
import {
  createReservationInvitationToken,
  getReservationInvitationCookieName,
} from "./features/reservation/backend/reservation-invitation-capability";
import { reservationInvitationTokenQueryParam } from "./features/reservation/reservation-access-token";
import { reservationInviteeIdSchema } from "./features/reservation-invitees/reservation-invitee";

const localizedSignInPathname = new RegExp(
  `^/(?:${locales.join("|")})/auth/sign-in$`
);

let administrationAccessResult:
  | "administrator"
  | "signed-out"
  | "not-administrator" = "administrator";
let administrationAccessFailure: unknown;
const administrationRequestHeaders: Headers[] = [];
const readAdministrationRequestAccess = async (headers: Headers) => {
  administrationRequestHeaders.push(headers);
  if (administrationAccessFailure !== undefined) {
    throw administrationAccessFailure;
  }
  return administrationAccessResult;
};

mock.module(
  "./features/administrators/server/administration-request-access.server",
  () => ({ readAdministrationRequestAccess })
);
const scheduledAgentPageRequests: AgentPageRequest[] = [];
mock.module("./shared/backend/agent-traffic/agent-page-request", () => ({
  scheduleAgentPageRequest: (pageRequest: AgentPageRequest) => {
    scheduledAgentPageRequests.push(pageRequest);
  },
}));
const { config, proxy } = await import("./proxy");

beforeEach(() => {
  administrationAccessResult = "administrator";
  administrationAccessFailure = undefined;
  administrationRequestHeaders.length = 0;
  scheduledAgentPageRequests.length = 0;
});

// A signed-in request reads the saved language preference, whose logs share
// stdout with the inspection result.
const inspectionMarker = "proxy-inspection:";
const inspectedResponses = (result: { readonly stdout: string }) =>
  JSON.parse(
    result.stdout.slice(
      result.stdout.lastIndexOf(inspectionMarker) + inspectionMarker.length
    )
  );

type InspectedRequest = readonly [
  url: string,
  init: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
];

const inspectProxyResponses = (
  requests: readonly InspectedRequest[],
  env: Readonly<Record<string, string | undefined>>
) =>
  runCommand(
    [
      process.execPath,
      "--preload",
      "./shared/testing/workspace-test-env.ts",
      "-e",
      `
        const { NextRequest } = await import("next/server");
        const { proxy } = await import("./proxy.ts");
        const results = [];
        for (const [url, options] of ${JSON.stringify(requests)}) {
          const response = await proxy(new NextRequest(url, options));
          results.push({
            status: response.status,
            location: response.headers.get("location"),
            cacheControl: response.headers.get("cache-control"),
            referrerPolicy: response.headers.get("referrer-policy"),
          });
        }
        process.stdout.write("\\n${inspectionMarker}" + JSON.stringify(results));
      `,
    ],
    { cwd: import.meta.dir, env }
  );

const checkoutEntryRequests: readonly InspectedRequest[] = [
  [
    "https://branch-preview.vercel.app/en-US/checkout/pay?state=synthetic%2Bsummary",
    {},
  ],
  [
    "https://branch-preview.vercel.app/cs-CZ/checkout/pay?state=synthetic-summary",
    { method: "HEAD" },
  ],
  [
    "https://branch-preview.vercel.app/checkout/pay?state=synthetic-summary",
    {},
  ],
  ["https://immutable-preview.vercel.app/en-US/checkout/pay", {}],
  ["https://branch-preview.vercel.app/en-US/cowork", {}],
  [
    "https://branch-preview.vercel.app/en-US/checkout/pay/return/synthetic-order",
    {},
  ],
  [
    "https://branch-preview.vercel.app/en-US/checkout/pay",
    { method: "POST", headers: { "next-action": "synthetic-action" } },
  ],
  [
    "https://branch-preview.vercel.app/en-US/checkout/pay?state=synthetic-summary",
    { headers: { rsc: "1" } },
  ],
  ["https://branch-preview.vercel.app/en-US/account", {}],
  [
    "https://immutable-preview.vercel.app/en-US/account",
    { headers: { cookie: "better-auth.session_token=synthetic-session" } },
  ],
  ["https://branch-preview.vercel.app/en-US", {}],
  ["https://branch-preview.vercel.app/en-US/reservation/cowork", {}],
  [
    "https://workspace.deskohub.cz/en-US/checkout/pay?state=synthetic-summary",
    {},
  ],
  ["https://immutable-preview.vercel.app/en/faq?utm_source=synthetic", {}],
  ["https://branch-preview.vercel.app/en-US/admin", { method: "HEAD" }],
  [
    "https://branch-preview.vercel.app/cs-CZ/reservation/access/synthetic-order?accessToken=synthetic-token",
    {},
  ],
  // On Vercel the request URL names the visited host; Host doesn't override it.
  [
    "https://workspace-alias.vercel.app/en-US/faq",
    { headers: { host: "workspace.deskohub.cz" } },
  ],
];

const deployedSettings = {
  development: undefined,
  preview: undefined,
  production: vercelProductionSettings,
};

const inspectCheckoutEntry = (
  deploymentEnvironment: "preview" | "production" | "development"
) =>
  inspectProxyResponses(checkoutEntryRequests, {
    ...process.env,
    ...deployedSettings[deploymentEnvironment],
    VERCEL_ENV: deploymentEnvironment,
    // Deployed environments require a Resend key; the test env omits it.
    EMAIL_API_KEY: "re_test",
    VERCEL_URL: "immutable-preview.vercel.app",
    VERCEL_PROJECT_PRODUCTION_URL: "workspace.example",
    VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-preview-bypass",
  });

// Each environment needs its own process because `env` captures VERCEL_ENV at
// load; tests share one inspection per environment.
const checkoutEntryInspections = new Map<
  "preview" | "production" | "development",
  ReturnType<typeof inspectCheckoutEntry>
>();
const inspectCheckoutEntryOnce = (
  deploymentEnvironment: "preview" | "production" | "development"
) => {
  const existing = checkoutEntryInspections.get(deploymentEnvironment);
  if (existing) return existing;

  const inspection = inspectCheckoutEntry(deploymentEnvironment);
  checkoutEntryInspections.set(deploymentEnvironment, inspection);
  return inspection;
};

test("starts Preview payment on the callback host before issuing its host-only cookie", async () => {
  const result = await inspectCheckoutEntryOnce("preview");
  expect(result.exitCode).toBe(0);
  const responses = inspectedResponses(result);

  for (const index of [0, 1, 2, 7]) {
    const response = responses[index];
    expect(response.status).toBe(307);
    const location = new URL(response.location);
    expect(location.origin).toBe("https://immutable-preview.vercel.app");
    expect(location.pathname).toBe(
      ["/en-US/checkout/pay", "/cs-CZ/checkout/pay", "/checkout/pay"][index] ??
        "/en-US/checkout/pay"
    );
    expect(location.searchParams.get("state")).toBe(
      index === 0 ? "synthetic+summary" : "synthetic-summary"
    );
    expect(location.searchParams.get("x-vercel-protection-bypass")).toBe(
      "synthetic-preview-bypass"
    );
    expect(location.searchParams.get("x-vercel-set-bypass-cookie")).toBe(
      "true"
    );
    expect(response.cacheControl).toBe("private, no-store");
    expect(response.referrerPolicy).toBe("no-referrer");
  }

  for (const index of [4, 5]) {
    expect(responses[index].status).toBe(307);
    expect(new URL(responses[index].location).origin).toBe(
      "https://immutable-preview.vercel.app"
    );
  }
  for (const index of [3, 6]) {
    expect(responses[index].location).toBeNull();
    expect(responses[index].status).toBe(200);
  }
});

test("uses the Preview callback host before sign-in and reservation preparation", async () => {
  const result = await inspectCheckoutEntryOnce("preview");
  expect(result.exitCode).toBe(0);
  const responses = inspectedResponses(result);
  for (const index of [8, 10, 11]) {
    expect(responses[index].status).toBe(307);
    expect(new URL(responses[index].location).origin).toBe(
      "https://immutable-preview.vercel.app"
    );
  }
  expect(responses[9].location).toBeNull();
  expect(responses[9].status).toBe(200);
});

test("retains Development payment origins", async () => {
  const result = await inspectCheckoutEntryOnce("development");
  expect(result.exitCode).toBe(0);
  const responses = inspectedResponses(result);
  for (const index of [0, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    expect(responses[index].location).toBeNull();
  }
});

test("moves Production alias page loads to the canonical origin with their path and query", async () => {
  const result = await inspectCheckoutEntryOnce("production");
  expect(result.exitCode).toBe(0);
  const responses = inspectedResponses(result);
  const canonicalUrls = new Map([
    [
      0,
      "https://workspace.deskohub.cz/en-US/checkout/pay?state=synthetic%2Bsummary",
    ],
    [
      1,
      "https://workspace.deskohub.cz/cs-CZ/checkout/pay?state=synthetic-summary",
    ],
    [3, "https://workspace.deskohub.cz/en-US/checkout/pay"],
    [10, "https://workspace.deskohub.cz/en-US"],
    [13, "https://workspace.deskohub.cz/en/faq?utm_source=synthetic"],
    [14, "https://workspace.deskohub.cz/en-US/admin"],
    [
      15,
      "https://workspace.deskohub.cz/cs-CZ/reservation/access/synthetic-order?accessToken=synthetic-token",
    ],
    [16, "https://workspace.deskohub.cz/en-US/faq"],
  ]);
  for (const [index, canonicalUrl] of canonicalUrls) {
    expect(responses[index].status).toBe(308);
    expect(responses[index].location).toBe(canonicalUrl);
  }
  // The query can carry a credential, so private paths redirect privately.
  for (const index of [8, 14, 15]) {
    expect(responses[index].cacheControl).toBe("private, no-store");
  }
  expect(responses[15].referrerPolicy).toBe("no-referrer");
  expect(responses[10].cacheControl).toBeNull();
  // A Server Action finishes where it was posted; the canonical host serves.
  for (const index of [6, 12]) {
    expect(responses[index].location).toBeNull();
    expect(responses[index].status).toBe(200);
  }
});

test("lets Preview deployments serve a bare language on their own host", async () => {
  const result = await inspectCheckoutEntryOnce("preview");
  expect(result.exitCode).toBe(0);
  const response = inspectedResponses(result)[13];
  expect(response.status).toBe(308);
  expect(response.location).toBe(
    "https://immutable-preview.vercel.app/en-US/faq?utm_source=synthetic"
  );
});

// Behind TLS termination a container's server sees its listen address in the
// request URL, and the protocol Next derives from X-Forwarded-Proto.
const containerRequests: readonly InspectedRequest[] = [
  [
    "https://0.0.0.0:8080/en-US/faq",
    { headers: { host: "workspace-public.example" } },
  ],
  [
    "https://0.0.0.0:8080/en-US/faq?utm_source=synthetic",
    { headers: { host: "workspace-service.run.example" } },
  ],
  // A client can set X-Forwarded-Host; only Host names the addressed host.
  [
    "https://0.0.0.0:8080/en-US/faq",
    {
      headers: {
        host: "workspace-service.run.example",
        "x-forwarded-host": "workspace-public.example",
      },
    },
  ],
  // Plain HTTP that reached the server without TLS.
  [
    "http://0.0.0.0:8080/en-US/faq",
    { headers: { host: "workspace-public.example" } },
  ],
  // The configured public origin is canonical, even over the site's.
  [
    "https://0.0.0.0:8080/en-US/faq",
    { headers: { host: "workspace.deskohub.cz" } },
  ],
];

const inspectContainer = (deploymentStage: "preview" | "production") =>
  inspectProxyResponses(containerRequests, {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("VERCEL"))
    ),
    ...containerProductionSettings,
    EMAIL_API_KEY: "re_test",
    WORKSPACE_DEPLOYMENT_STAGE: deploymentStage,
    WORKSPACE_PUBLIC_ORIGIN: "https://workspace-public.example",
    WORKSPACE_RUNTIME_HOST: "container",
    WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: "x-client-address",
  });

test.each([
  ["Preview", "preview", 307],
  ["Production", "production", 308],
] as const)(
  "serves a TLS-terminated container %s on its public origin and moves other hosts there",
  async (_name, deploymentStage, redirectStatus) => {
    const result = await inspectContainer(deploymentStage);
    expect(result.exitCode).toBe(0);
    const responses = inspectedResponses(result);
    expect(responses[0]).toMatchObject({ status: 200, location: null });
    expect(responses[1]).toMatchObject({
      status: redirectStatus,
      location:
        "https://workspace-public.example/en-US/faq?utm_source=synthetic",
    });
    for (const index of [2, 4]) {
      expect(responses[index]).toMatchObject({
        status: redirectStatus,
        location: "https://workspace-public.example/en-US/faq",
      });
    }
  }
);

test("keeps Vercel Production's canonical origin when a public origin is configured", async () => {
  const result = await inspectProxyResponses(
    [["https://workspace-alias.vercel.app/en-US/faq?utm_source=synthetic", {}]],
    {
      ...process.env,
      ...vercelProductionSettings,
      VERCEL_ENV: "production",
      WORKSPACE_PUBLIC_ORIGIN: "https://workspace-public.example",
    }
  );
  expect(result.exitCode).toBe(0);
  expect(inspectedResponses(result)[0]).toMatchObject({
    status: 308,
    location: "https://workspace.deskohub.cz/en-US/faq?utm_source=synthetic",
  });
});

test("moves a container Preview's plain HTTP page loads to its HTTPS origin", async () => {
  const response = inspectedResponses(await inspectContainer("preview"))[3];
  expect(response.location).toBe("https://workspace-public.example/en-US/faq");
});

// Every redirect the proxy answers a container with names its public origin:
// its listen address, in the request URL, is unreachable for the client.
test("keeps a container's redirects on its public origin", async () => {
  const publicHost = { headers: { host: "workspace-public.example" } };
  const result = await inspectProxyResponses(
    [
      ["http://0.0.0.0:3000/faq?utm_source=synthetic", publicHost],
      ["http://0.0.0.0:3000/en-us/faq", publicHost],
      ["http://0.0.0.0:3000/app", publicHost],
      ["http://0.0.0.0:3000/admin/bookings", publicHost],
      ["http://0.0.0.0:3000/en-US/account?section=profile", publicHost],
      ["http://127.0.0.1:3000/en-US/faq", publicHost],
      // A path that spells another host stays a path on the public origin.
      [
        "http://0.0.0.0:3000//attacker.example/x",
        { headers: { host: "workspace-service.run.example" } },
      ],
    ],
    {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !name.startsWith("VERCEL")
        )
      ),
      ...containerProductionSettings,
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      WORKSPACE_PUBLIC_ORIGIN: "https://workspace-public.example",
      WORKSPACE_RUNTIME_HOST: "container",
      WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: "x-client-address",
    }
  );
  expect(result.exitCode).toBe(0);
  const locations = inspectedResponses(result).map(
    (response: { readonly location: string | null }) => response.location
  );
  expect(locations[0]).toMatch(
    /^https:\/\/workspace-public\.example\/[a-z]{2}-[A-Z]{2}\/faq\?utm_source=synthetic$/
  );
  expect(locations[1]).toBe("https://workspace-public.example/en-US/faq");
  expect(locations[2]).toBe("https://workspace-public.example/app/");
  expect(locations[3]).toStartWith("https://workspace-public.example/");
  expect(locations[4]).toStartWith("https://workspace-public.example/en-US/");
  expect(locations[5]).toBeNull();
  expect(locations[6]).toBe(
    "https://workspace-public.example//attacker.example/x"
  );
});

const unprefixedAdministrationPaths = [
  "/admin",
  "/admin/",
  "/admin/bookings",
  "/admin/bookings/booking-id",
  "/admin/reservations",
  "/admin/reservations/reservation-id",
  "/admin/customers",
  "/admin/customers/customer-id",
  "/admin/customers/customer-id/create-code",
  "/admin/customers/customer-id/create-voucher",
  "/admin/discounts",
  "/admin/codes",
  "/admin/codes/code-id",
  "/admin/sales",
  "/admin/invoices/invoice-id/pdf",
] as const;

const administrationPaths = [
  ...unprefixedAdministrationPaths,
  ...unprefixedAdministrationPaths.flatMap((pathname) => [
    `/en-US${pathname}`,
    `/cs-CZ${pathname}`,
  ]),
];

const sessionCookie = "better-auth.session_token=synthetic-session";

const expectPrivateAdministrationResponse = (response: Response) => {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const vary = response.headers
    .get("vary")
    ?.split(",")
    .map((value) => value.trim().toLowerCase());
  expect(vary).toContain("cookie");
  expect(vary).not.toContain("authorization");
};

describe("administration route boundary", () => {
  test("matches every administration route including dotted identifiers", () => {
    for (const pathname of [
      ...administrationPaths,
      "/admin//reservations",
      "/admin/reservations/reservation.with.dots",
      "/admin/reservations/reservation%2Ewith%2Edots",
      "/admin/customers/customer.with.dots/create-code",
      "/cs-CZ/admin/reservations/reservation.with.dots",
      "/en-US/admin/invoices/invoice.with.dots/pdf",
    ]) {
      expect(
        unstable_doesMiddlewareMatch({
          config,
          url: `https://workspace.example${pathname}`,
        })
      ).toBe(true);
    }
  });

  test("does not classify paths with an admin-like prefix as administration", async () => {
    for (const pathname of ["/administrator", "/admin-help"]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${pathname}`)
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        `https://workspace.example/cs-CZ${pathname}`
      );
    }
  });

  test("redirects every concrete administration route without a session cookie", async () => {
    for (const pathname of administrationPaths) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${pathname}`)
      );

      expect(response.status).toBe(307);
      const location = response.headers.get("location");
      assert(location);
      expect(new URL(location).pathname).toMatch(localizedSignInPathname);
      expectPrivateAdministrationResponse(response);
    }
    expect(administrationRequestHeaders).toHaveLength(0);
  });

  test("recognizes encoded, odd, and malformed administration path spellings", async () => {
    for (const pathname of [
      "/xx-XX/admin",
      "/%61dmin/reservations",
      "/cs-CZ/%61dmin",
      "/en-US/admin%2Freservations",
      "/en-US/admin/%",
    ]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${pathname}`)
      );

      expect(response.status).toBe(307);
      const location = response.headers.get("location");
      assert(location);
      expect(new URL(location).pathname).toMatch(localizedSignInPathname);
      expectPrivateAdministrationResponse(response);
    }
  });

  test("moves a loosely spelled administration locale to the exact locale privately", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/cs-cz/admin/reservations")
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/cs-CZ/admin/reservations"
    );
    expectPrivateAdministrationResponse(response);
  });

  test("redirects a cookie-less localized invoice request to sign-in with its return path", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin/invoices?page=2")
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/en-US/auth/sign-in?returnTo=%2Fen-US%2Fadmin%2Finvoices%3Fpage%3D2"
    );
    expectPrivateAdministrationResponse(response);
  });

  test("uses Accept-Language for cookie-less unprefixed administration sign-in", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/admin", {
        headers: { "accept-language": "cs" },
      })
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/cs-CZ/auth/sign-in?returnTo=%2Fadmin"
    );
    expectPrivateAdministrationResponse(response);
  });

  test("redirects cookie-less HEAD requests to the same sign-in continuation", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin/invoices?page=2", {
        method: "HEAD",
      })
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/en-US/auth/sign-in?returnTo=%2Fen-US%2Fadmin%2Finvoices%3Fpage%3D2"
    );
    expectPrivateAdministrationResponse(response);
    expect(administrationRequestHeaders).toHaveLength(0);
  });

  test("passes an administration Server Action through without a session cookie", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin/discounts", {
        method: "POST",
        headers: { "next-action": "action-id" },
      })
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("location")).toBeNull();
    expectPrivateAdministrationResponse(response);
    expect(administrationRequestHeaders).toHaveLength(0);
  });

  test("passes a session-cookie administration page through with its request path", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin/invoices?page=2", {
        headers: { cookie: sessionCookie },
      })
    );

    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(
      response.headers.get(
        "x-middleware-request-x-deskohub-administration-path"
      )
    ).toBe("/en-US/admin/invoices?page=2");
    expectPrivateAdministrationResponse(response);
    expect(administrationRequestHeaders).toHaveLength(1);
    expect(administrationRequestHeaders[0]?.get("cookie")).toBe(sessionCookie);
  });

  test("keeps an invoice's administration page and credit note private whatever they answer", async () => {
    // A hidden invoice's pages answer the admin 404 from the app; the private
    // headers come from here.
    for (const pathname of [
      "/en-US/admin/invoices/invoice-id",
      "/en-US/admin/invoices/invoice-id/corrective-document",
    ]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${pathname}`, {
          headers: { cookie: sessionCookie },
        })
      );

      expect(response.headers.get("x-middleware-next")).toBe("1");
      expectPrivateAdministrationResponse(response);
    }
  });

  test("rewrites non-administrators for GET, HEAD, RSC, and unprefixed page requests", async () => {
    administrationAccessResult = "not-administrator";
    const responses: Response[] = [];
    for (const request of [
      new NextRequest(
        "https://workspace.example/cs-CZ/admin/bookings?tab=recent",
        { headers: { cookie: sessionCookie } }
      ),
      new NextRequest("https://workspace.example/cs-CZ/admin/bookings", {
        method: "HEAD",
        headers: { cookie: sessionCookie },
      }),
      new NextRequest("https://workspace.example/cs-CZ/admin/bookings", {
        headers: { cookie: sessionCookie, rsc: "1" },
      }),
      new NextRequest("https://workspace.example/admin", {
        headers: { cookie: sessionCookie, "accept-language": "cs" },
      }),
    ]) {
      responses.push(await proxy(request));
    }

    expect(
      responses.map((response) => response.headers.get("x-middleware-rewrite"))
    ).toEqual([
      "https://workspace.example/cs-CZ/administration-not-found",
      "https://workspace.example/cs-CZ/administration-not-found",
      "https://workspace.example/cs-CZ/administration-not-found",
      "https://workspace.example/cs-CZ/administration-not-found",
    ]);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expectPrivateAdministrationResponse(response);
    }
    expect(administrationRequestHeaders).toHaveLength(4);
    expect(administrationRequestHeaders[2]?.get("rsc")).toBe("1");
  });

  test("redirects a stale session cookie to sign-in with its return path", async () => {
    administrationAccessResult = "signed-out";
    const response = await proxy(
      new NextRequest(
        "https://workspace.example/cs-CZ/admin/bookings?tab=recent",
        { headers: { cookie: sessionCookie } }
      )
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/cs-CZ/auth/sign-in?returnTo=%2Fcs-CZ%2Fadmin%2Fbookings%3Ftab%3Drecent"
    );
    expectPrivateAdministrationResponse(response);
    expect(administrationRequestHeaders).toHaveLength(1);
    expect(administrationRequestHeaders[0]?.get("cookie")).toBe(sessionCookie);
  });

  test("returns a private unavailable response when the administrator reader rejects", async () => {
    administrationAccessFailure = new Error("synthetic reader failure");
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin/bookings", {
        headers: { cookie: sessionCookie },
      })
    );

    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
    expect(response.headers.get("location")).toBeNull();
    expectPrivateAdministrationResponse(response);
    expect(administrationRequestHeaders).toHaveLength(1);
  });

  test("passes administration Server Actions with a session cookie without reading access", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin/discounts", {
        method: "POST",
        headers: { cookie: sessionCookie, "next-action": "action-id" },
      })
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("location")).toBeNull();
    expectPrivateAdministrationResponse(response);
    expect(administrationRequestHeaders).toHaveLength(0);
  });

  test("overwrites a client-sent administration request path header", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin/discounts", {
        headers: {
          cookie: sessionCookie,
          "x-deskohub-administration-path": "/client-supplied",
        },
      })
    );

    expect(
      response.headers.get(
        "x-middleware-request-x-deskohub-administration-path"
      )
    ).toBe("/en-US/admin/discounts");
    expectPrivateAdministrationResponse(response);
  });
});

test("passes Server Action requests through without mutating the response", async () => {
  const request = new NextRequest(
    "https://workspace.example/en-US/checkout/pay",
    {
      method: "POST",
      headers: {
        "next-action": "action-id",
      },
    }
  );

  const response = await proxy(request);

  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.cookies.get(localeCookieName)).toBeUndefined();
});

describe("locale negotiation", () => {
  const localeRedirect = async (url: string, headers: HeadersInit = {}) => {
    const response = await proxy(new NextRequest(url, { headers }));
    return {
      status: response.status,
      location: response.headers.get("location"),
    };
  };

  test("opens Czech for a request that states no language", async () => {
    for (const [path, localized] of [
      ["/", "/cs-CZ"],
      ["/faq?x=1", "/cs-CZ/faq?x=1"],
    ]) {
      expect(await localeRedirect(`https://workspace.example${path}`)).toEqual({
        status: 307,
        location: `https://workspace.example${localized}`,
      });
    }
  });

  test("opens the locale of a language the site serves", async () => {
    for (const [acceptLanguage, localized] of [
      ["de-AT,de;q=0.9", "/de-DE/faq"],
      ["sk-SK,sk;q=0.9", "/sk-SK/faq"],
      ["uk,ru;q=0.8", "/uk-UA/faq"],
      ["vi-VN,vi;q=0.9", "/vi-VN/faq"],
      ["hi,en;q=0.8", "/hi-IN/faq"],
    ]) {
      expect(
        await localeRedirect("https://workspace.example/faq", {
          "accept-language": acceptLanguage,
        })
      ).toEqual({
        status: 307,
        location: `https://workspace.example${localized}`,
      });
    }
  });

  test("opens English for languages the site doesn't serve", async () => {
    for (const acceptLanguage of ["ru-RU,ru;q=0.9", "fr-FR,fr;q=0.9"]) {
      expect(
        await localeRedirect("https://workspace.example/faq", {
          "accept-language": acceptLanguage,
        })
      ).toEqual({
        status: 307,
        location: "https://workspace.example/en-US/faq",
      });
    }
  });

  test("moves a loosely spelled locale prefix permanently to the exact locale", async () => {
    for (const [path, exact] of [
      ["/en-us/faq?x=1", "/en-US/faq?x=1"],
      ["/EN-US", "/en-US"],
      ["/cs-cz/pricing", "/cs-CZ/pricing"],
      ["/en/faq", "/en-US/faq"],
      ["/CS/faq", "/cs-CZ/faq"],
      ["/En/faq", "/en-US/faq"],
      ["/en/account", "/en-US/account"],
      ["/cs/admin", "/cs-CZ/admin"],
      ["/de-de/faq", "/de-DE/faq"],
      ["/sk/faq", "/sk-SK/faq"],
      ["/UK/faq", "/uk-UA/faq"],
      ["/vi/faq", "/vi-VN/faq"],
      ["/hi/faq", "/hi-IN/faq"],
    ]) {
      // The URL alone decides, whatever the visitor's language or cookie.
      expect(
        await localeRedirect(`https://workspace.example${path}`, {
          "accept-language": "de",
          cookie: `${localeCookieName}=en-US`,
        })
      ).toEqual({ status: 308, location: `https://workspace.example${exact}` });
    }
  });

  test("leaves a bare language segment the site doesn't serve as a path", async () => {
    // French has no locale, so `/fr` is not a misspelled locale prefix.
    expect(
      await localeRedirect("https://workspace.example/fr/faq", {
        "accept-language": "ru",
      })
    ).toEqual({
      status: 307,
      location: "https://workspace.example/en-US/fr/faq",
    });
  });

  test("keeps a credential-bearing link's exact-locale redirect private", async () => {
    const response = await proxy(
      new NextRequest(
        `https://workspace.example/en/reservation/access/synthetic-order?${reservationAccessTokenQueryParam}=synthetic-token`
      )
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(
      `https://workspace.example/en-US/reservation/access/synthetic-order?${reservationAccessTokenQueryParam}=synthetic-token`
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});

describe("mobile web app under /app/", () => {
  test("hands app paths on without locale, sign-in or administration handling", async () => {
    for (const path of [
      "/app/",
      "/app/account",
      "/app/account/security?tab=passkeys",
      "/app/admin",
    ]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          headers: {
            "accept-language": "en-US",
            cookie: `${localeCookieName}=en-US`,
          },
        })
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    }
    expect(administrationRequestHeaders).toHaveLength(0);
  });

  test("moves the bare path permanently into the installed app's scope", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/app?source=pwa")
    );

    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/app/?source=pwa"
    );
  });
});

describe("APK downloads", () => {
  const matchesProxy = (pathname: string) =>
    unstable_doesMiddlewareMatch({
      config,
      url: `https://workspace.example${pathname}`,
    });

  test("skip the locale redirect, unlike the /android page", () => {
    expect(matchesProxy("/android/download")).toBe(false);
    expect(matchesProxy("/android")).toBe(true);
    expect(matchesProxy("/android/downloads")).toBe(true);
  });
});

describe("dotted paths under a locale prefix", () => {
  const matchesProxy = (pathname: string) =>
    unstable_doesMiddlewareMatch({
      config,
      url: `https://workspace.example${pathname}`,
    });

  test("reach the proxy whatever the prefix's letter case", () => {
    for (const pathname of [
      "/CS-cz/x.txt",
      "/en-us/x.html",
      "/EN-US/a/b.php",
      "/cs-CZ/nope.html",
      "/de-de/x.html",
    ]) {
      expect(matchesProxy(pathname)).toBe(true);
    }
  });

  test("leave root files, build assets and API routes out of the proxy", () => {
    for (const pathname of [
      "/robots.txt",
      "/sitemap.xml",
      "/llms.txt",
      "/.well-known/security.txt",
      "/.well-known/assetlinks.json",
      "/.well-known/apple-app-site-association",
      indexNowKeyPathname,
      "/favicon.ico",
      "/favicon.png",
      "/apple-touch-icon.png",
      "/manifest.webmanifest",
      "/official-company-extract.pdf",
      "/_next/static/chunks/main.js",
      "/api/v1/cli/file.json",
    ]) {
      expect(matchesProxy(pathname)).toBe(false);
    }
  });

  // Next strips the suffix before the proxy sees the URL, so these requests
  // would pass for page loads.
  test("leave RSC and segment requests under a locale out of the proxy", () => {
    for (const pathname of [
      "/en-US/faq.rsc",
      "/en-us/faq.rsc",
      "/cs-CZ/pricing.prefetch.rsc",
      "/cs-CZ/pricing.segments/_tree.segment.rsc",
      "/en-US/faq.segments/$c$locale/__PAGE__.segment.rsc",
    ]) {
      expect(matchesProxy(pathname)).toBe(false);
    }
  });

  test("move a loosely spelled locale prefix permanently to the exact locale", async () => {
    for (const [path, exact] of [
      ["/CS-cz/x.txt", "/cs-CZ/x.txt"],
      ["/en-us/x.html", "/en-US/x.html"],
      ["/EN-US/a/b.php?x=1", "/en-US/a/b.php?x=1"],
      ["/de-de/x.html", "/de-DE/x.html"],
    ]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`)
      );

      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(
        `https://workspace.example${exact}`
      );
    }
  });

  // Under a prefix that names no locale (`/fr-fr`), the `afterFiles` rewrite
  // in `next.config.mjs` then gives the path the locale redirect.
  test("go on untouched under an exact locale or a prefix that names none", async () => {
    for (const path of [
      "/cs-CZ/nope.html",
      "/en-US/a/b.php",
      "/fr-fr/x.html",
      "/xx-YY/a.txt",
    ]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          headers: { "accept-language": "de" },
        })
      );

      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(response.headers.get("location")).toBeNull();
      expect(response.cookies.get(localeCookieName)).toBeUndefined();
    }
  });
});

test("continues to persist the locale for ordinary localized requests", async () => {
  const request = new NextRequest("https://workspace.example/cs-CZ");

  const response = await proxy(request);

  expect(response.cookies.get(localeCookieName)?.value).toBe("cs-CZ");
});

test.each([
  ["cs-CZ,cs;q=0.9,en;q=0.8", "cs-CZ"],
  ["en-US,en;q=0.9", "en-US"],
] as const)(
  "opens an unprefixed referral share link in the visitor's language for %s",
  async (acceptLanguage, locale) => {
    const response = await proxy(
      new NextRequest("https://workspace.example/account?ref=RFL12345", {
        headers: { "accept-language": acceptLanguage },
      })
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `https://workspace.example/${locale}/account?ref=RFL12345`
    );
  }
);

describe("legacy account section links", () => {
  test("redirects a localized ?section= link to the section's path, keeping other parameters", async () => {
    const response = await proxy(
      new NextRequest(
        "https://workspace.example/cs-CZ/account?section=security&utm_source=email"
      )
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/cs-CZ/account/security?utm_source=email"
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.cookies.get(localeCookieName)?.value).toBe("cs-CZ");
  });

  test("redirects an unknown section to the account itself", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/account?section=unknown")
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/en-US/account"
    );
  });

  test("redirects an unprefixed ?section= link straight to the localized section path", async () => {
    const response = await proxy(
      new NextRequest(
        "https://workspace.example/account?section=billing&ref=RFL12345",
        { headers: { "accept-language": "cs-CZ,cs;q=0.9" } }
      )
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/cs-CZ/account/billing?ref=RFL12345"
    );
  });

  test("serves section paths and other account pages without a redirect", async () => {
    for (const path of [
      "/en-US/account",
      "/en-US/account/profile",
      "/en-US/account/legal?section=profile",
    ]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`)
      );

      expect(response.headers.get("location")).toBeNull();
    }
  });
});

test("prevents private reservation responses from being cached", async () => {
  for (const path of [
    "/en-US/reservation/status/reservation-id?outcome=success",
    "/en-US/reservation/access/reservation-id?accessToken=sensitive",
    "/en-US/reservation/invoice/reservation-id?accessToken=sensitive",
  ]) {
    const response = await proxy(
      new NextRequest(`https://workspace.example${path}`)
    );

    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});

test.each(["access", "invoice"])(
  "exchanges a valid reservation capability on %s for a private cookie",
  async (route) => {
    const orderId = workspaceReservationIdSchema.make("reservation-id");
    const accessToken = Effect.runSync(
      createReservationAccessToken({ orderId, locale: "en-US" })
    );
    const response = await proxy(
      new NextRequest(
        `https://workspace.example/en-US/reservation/${route}/${orderId}?${reservationAccessTokenQueryParam}=${encodeURIComponent(accessToken)}`
      )
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      `https://workspace.example/en-US/reservation/${route}/${orderId}`
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(
      response.cookies.get(getReservationAccessCookieName(orderId))?.value
    ).toEqual(expect.any(String));
  }
);

test("exchanges a pass holder's link only on its own access page", async () => {
  const orderId = orderIdSchema.make("01900000-0000-7000-8000-000000000014");
  const holderAccountId = customerAccountIdSchema.make("synthetic-pass-holder");
  const origin = new URL("https://workspace.example");
  const locale = "en-US";
  const link = Effect.runSync(
    createUnlimitedAccessUrl({ orderId, holderAccountId, origin, locale })
  );
  const response = await proxy(new NextRequest(link));
  const cookieName = getUnlimitedAccessCookieName(orderId);
  const cookie = response.cookies.get(cookieName);
  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe(
    new URL(`/${locale}/reservation/access/${orderId}`, origin).href
  );
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(cookie).toMatchObject({
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 86400,
  });
  assert(cookie);
  expect(
    Effect.runSync(openUnlimitedAccessCookie(orderId, cookie.value))(
      holderAccountId
    )
  ).toBe(true);
  expect(
    response.cookies.get(getReservationAccessCookieName(orderId))
  ).toBeUndefined();

  const original = new URL(link);
  const ordinaryToken = Effect.runSync(
    createReservationAccessToken({
      orderId: workspaceReservationIdSchema.make(orderId),
      locale,
    })
  );
  const passToken = original.searchParams.get(unlimitedAccessTokenQueryParam);
  assert(passToken);
  const wrongLocale = locales.find((candidate) => candidate !== locale);
  assert(wrongLocale);
  const rejected = [
    [
      original.pathname.replace("/access/", "/status/"),
      unlimitedAccessTokenQueryParam,
      passToken,
    ],
    [
      original.pathname.replace("/access/", "/invoice/"),
      unlimitedAccessTokenQueryParam,
      passToken,
    ],
    [
      original.pathname.replace(
        orderId,
        "01900000-0000-7000-8000-000000000015"
      ),
      unlimitedAccessTokenQueryParam,
      passToken,
    ],
    [
      original.pathname.replace(locale, wrongLocale),
      unlimitedAccessTokenQueryParam,
      passToken,
    ],
    [original.pathname, reservationAccessTokenQueryParam, passToken],
    [
      original.pathname.replace("/access/", "/status/"),
      reservationAccessTokenQueryParam,
      passToken,
    ],
    [original.pathname, unlimitedAccessTokenQueryParam, ordinaryToken],
  ] as const;
  for (const [pathname, query, value] of rejected) {
    const url = new URL(pathname, origin);
    url.searchParams.set(query, value);
    const response = await proxy(new NextRequest(url));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.cookies.get(cookieName)).toBeUndefined();
  }
  for (const param of [
    unlimitedAccessTokenQueryParam,
    reservationAccessTokenQueryParam,
  ]) {
    const ambiguous = new URL(original);
    ambiguous.searchParams.append(param, passToken);
    expect((await proxy(new NextRequest(ambiguous))).status).toBe(404);
  }
});

test("exchanges an invitation on the access page for its own cookie", async () => {
  const orderId = workspaceReservationIdSchema.make("reservation-id");
  const invitationToken = Effect.runSync(
    createReservationInvitationToken({
      orderId,
      inviteeId: reservationInviteeIdSchema.make("invitee-id"),
      locale: "en-US",
    })
  );
  const response = await proxy(
    new NextRequest(
      `https://workspace.example/en-US/reservation/access/${orderId}?${reservationInvitationTokenQueryParam}=${encodeURIComponent(invitationToken)}`
    )
  );

  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe(
    `https://workspace.example/en-US/reservation/access/${orderId}`
  );
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(
    response.cookies.get(getReservationInvitationCookieName(orderId))?.value
  ).toEqual(expect.any(String));
  expect(
    response.cookies.get(getReservationAccessCookieName(orderId))
  ).toBeUndefined();
});

test("rejects an invitation outside the access page or posing as an access token", async () => {
  const orderId = workspaceReservationIdSchema.make("reservation-id");
  const invitationToken = Effect.runSync(
    createReservationInvitationToken({
      orderId,
      inviteeId: reservationInviteeIdSchema.make("invitee-id"),
      locale: "en-US",
    })
  );
  const token = encodeURIComponent(invitationToken);

  for (const url of [
    `https://workspace.example/en-US/reservation/status/${orderId}?${reservationInvitationTokenQueryParam}=${token}`,
    `https://workspace.example/en-US/reservation/access/${orderId}?${reservationAccessTokenQueryParam}=${token}`,
    `https://workspace.example/en-US/reservation/access/other-order?${reservationInvitationTokenQueryParam}=${token}`,
    `https://workspace.example/cs-CZ/reservation/access/${orderId}?${reservationInvitationTokenQueryParam}=${token}`,
  ]) {
    const response = await proxy(new NextRequest(url));
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});

test("exchanges an access capability with preview bypass params and strips credentials", async () => {
  const orderId = workspaceReservationIdSchema.make("reservation-id");
  const accessToken = Effect.runSync(
    createReservationAccessToken({ orderId, locale: "en-US" })
  );
  const url = new URL(
    `https://workspace.example/en-US/reservation/access/${orderId}`
  );
  url.searchParams.set(reservationAccessTokenQueryParam, accessToken);
  url.searchParams.set(
    "x-vercel-protection-bypass",
    "synthetic-preview-bypass"
  );
  url.searchParams.set("x-vercel-set-bypass-cookie", "true");

  const response = await proxy(new NextRequest(url));

  expect(response.status).toBe(307);
  expect(response.headers.get("location")).toBe(
    `https://workspace.example/en-US/reservation/access/${orderId}`
  );
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(
    response.cookies.get(getReservationAccessCookieName(orderId))?.value
  ).toEqual(expect.any(String));
});

test("rejects malformed access preview bypass params without leaking credentials", async () => {
  const orderId = workspaceReservationIdSchema.make("reservation-id");
  const accessToken = Effect.runSync(
    createReservationAccessToken({ orderId, locale: "en-US" })
  );
  const malformedQuery = [
    (url: URL) => url.searchParams.set("redirect", "https://evil.example"),
    (url: URL) => {
      url.searchParams.append("x-vercel-protection-bypass", "synthetic-one");
      url.searchParams.append("x-vercel-protection-bypass", "synthetic-two");
    },
    (url: URL) => {
      url.searchParams.append("x-vercel-set-bypass-cookie", "true");
      url.searchParams.append("x-vercel-set-bypass-cookie", "true");
    },
    (url: URL) => url.searchParams.set("x-vercel-set-bypass-cookie", "false"),
    (url: URL) => url.searchParams.set("outcome", "success"),
  ];

  for (const addMalformedParam of malformedQuery) {
    const url = new URL(
      `https://workspace.example/en-US/reservation/access/${orderId}`
    );
    url.searchParams.set(reservationAccessTokenQueryParam, accessToken);
    addMalformedParam(url);

    const response = await proxy(new NextRequest(url));

    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    expect(
      response.cookies.get(getReservationAccessCookieName(orderId))
    ).toBeUndefined();
  }
});

test("keeps the legacy reservation capability bound to its issuance locale", async () => {
  const orderId = workspaceReservationIdSchema.make("reservation-id");
  const accessToken = Effect.runSync(
    createReservationAccessToken({ orderId, locale: "en-US" })
  );
  const response = await proxy(
    new NextRequest(
      `https://workspace.example/cs-CZ/reservation/access/${orderId}?${reservationAccessTokenQueryParam}=${encodeURIComponent(accessToken)}`
    )
  );

  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(
    response.cookies.get(getReservationAccessCookieName(orderId))
  ).toBeUndefined();
});

test("rejects invalid reservation capability exchanges without setting a cookie", async () => {
  const orderId = workspaceReservationIdSchema.make("reservation-id");
  const response = await proxy(
    new NextRequest(
      `https://workspace.example/en-US/reservation/access/${orderId}?${reservationAccessTokenQueryParam}=invalid`
    )
  );

  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(
    response.cookies.get(getReservationAccessCookieName(orderId))
  ).toBeUndefined();
});

test("prevents account and auth page responses from being cached", async () => {
  for (const path of [
    "/en-US/account",
    "/en-US/account/deleted",
    "/cs-CZ/account",
    "/en-US/auth/sign-in",
    "/cs-CZ/auth/callback",
  ]) {
    const response = await proxy(
      new NextRequest(`https://workspace.example${path}`)
    );

    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
});

test("keeps public pages cacheable while locale switching", async () => {
  const response = await proxy(
    new NextRequest("https://workspace.example/cs-CZ/reservation/cowork")
  );

  expect(response.headers.get("cache-control")).toBeNull();
});

test("does not treat a GET with a spoofed action header as a Server Action", async () => {
  const request = new NextRequest("https://workspace.example/", {
    headers: {
      "next-action": "spoofed-action-id",
    },
  });

  const response = await proxy(request);

  expect(response.headers.get("location")).toBe(
    "https://workspace.example/cs-CZ"
  );
});

test("redirects session-cookie unprefixed administration URLs to the resolved locale with query", async () => {
  const cases = [
    {
      url: "https://workspace.example/admin/cli/authenticate?code=SYNTHETIC-CODE",
      headers: {},
      location:
        "https://workspace.example/cs-CZ/admin/cli/authenticate?code=SYNTHETIC-CODE",
    },
    {
      url: "https://workspace.example/admin",
      headers: { "accept-language": "cs-CZ,cs;q=0.9" },
      location: "https://workspace.example/cs-CZ/admin",
    },
    {
      url: "https://workspace.example/admin/reservations?status=paid",
      headers: { cookie: `${localeCookieName}=cs-CZ` },
      location:
        "https://workspace.example/cs-CZ/admin/reservations?status=paid",
    },
  ];

  for (const { url, headers, location } of cases) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set(
      "cookie",
      [sessionCookie, requestHeaders.get("cookie")]
        .filter((value): value is string => value !== null)
        .join("; ")
    );
    const response = await proxy(
      new NextRequest(url, {
        headers: requestHeaders,
      })
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(location);
    expectPrivateAdministrationResponse(response);
  }
});

test.each([
  ["signed out", {}],
  ["signed in", { cookie: sessionCookie }],
])(
  "redirects the OAuth server's AI assistant pages to the locale with their signed query intact while %s",
  async (_label, headers) => {
    // The provider's signed query, with encoded values and a repeated key.
    const query =
      "?response_type=code&client_id=https%3A%2F%2Fassistant.invalid%2Fclient.json&scope=offerings%3Aread+reservations%3Aread&state=a%2Fb%3Dc&exp=1900000000&ba_iat=1899999400&ba_param=client_id&ba_param=scope&sig=SYNTHETIC-SIG_-";
    for (const path of ["/auth/connect", "/auth/consent"]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}${query}`, {
          headers: { ...headers, "accept-language": "cs-CZ,cs;q=0.9" },
        })
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        `https://workspace.example/cs-CZ${path}${query}`
      );
    }
  }
);

describe("AI assistant sign-in step", () => {
  const signedQuery =
    "?response_type=code&client_id=https%3A%2F%2Fassistant.invalid%2Fclient.json&scope=reservations%3Aread&state=s&exp=1900000000&ba_iat=1899999400&ba_param=client_id&sig=SYNTHETIC-SIG_-";

  test("sends a signed-out page load to the assistant sign-in with an HTTP redirect", async () => {
    const response = await proxy(
      new NextRequest(
        `https://workspace.example/en-US/auth/connect${signedQuery}`
      )
    );

    expect(response.status).toBe(307);
    const locationHeader = response.headers.get("location");
    assert(locationHeader);
    const location = new URL(locationHeader);
    expect(location.pathname).toBe("/en-US/auth/sign-in");
    expect(location.searchParams.get("for")).toBe("assistant");
    const returnToParam = location.searchParams.get("returnTo");
    assert(returnToParam);
    const returnTo = new URL(returnToParam, "https://workspace.example");
    expect(returnTo.pathname).toBe("/en-US/auth/connect");
    expect(returnTo.searchParams.get("client_id")).toBe(
      "https://assistant.invalid/client.json"
    );
    expect(returnTo.searchParams.has("sig")).toBe(false);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  test.each([
    [
      "a signed-in visitor",
      `/en-US/auth/connect${signedQuery}`,
      { cookie: sessionCookie },
    ],
    ["a request without a client", "/en-US/auth/connect", {}],
  ])("leaves %s to the page", async (_label, path, headers) => {
    const response = await proxy(
      new NextRequest(`https://workspace.example${path}`, { headers })
    );

    expect(response.headers.get("location")).toBeNull();
  });
});

describe("account render pathname hand-off", () => {
  const renderedPathname = (response: Response) =>
    response.headers.get("x-middleware-request-x-deskohub-request-pathname");

  const matchesProxy = (pathname: string) =>
    unstable_doesMiddlewareMatch({
      config,
      url: `https://workspace.example${pathname}`,
    });

  test("matches every account route including dotted segments", () => {
    for (const pathname of [
      "/account",
      "/account/security",
      "/account/unknown.foo",
      "/en-US/account",
      "/en-US/account/unknown.foo",
      "/en-US/account/x.png",
      "/cs-CZ/account/security.",
      "/en-US/account/legal/terms.pdf",
    ]) {
      expect(matchesProxy(pathname)).toBe(true);
    }
  });

  test("keeps API routes and static files out of the proxy", () => {
    for (const pathname of [
      "/api/account/customer-link",
      "/api/account/customer.link",
      "/_next/static/chunks/account.js",
      "/favicon.ico",
      "/workspace-location-map.jpeg",
      // The footer's company extract and the utility files serve from the
      // site root, without a locale prefix.
      "/official-company-extract.pdf",
      "/llms.txt",
      "/.well-known/security.txt",
      indexNowKeyPathname,
    ]) {
      expect(matchesProxy(pathname)).toBe(false);
    }
  });

  test("hands account renders their pathname, replacing a client's value", async () => {
    for (const path of [
      "/en-US/account",
      "/en-US/account/unknown",
      "/en-US/account/unknown.foo",
      "/cs-CZ/account/security",
    ]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          headers: { "x-deskohub-request-pathname": "/en-US/account" },
        })
      );

      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(renderedPathname(response)).toBe(path);
    }
  });

  test("hands an account Server Action's render its pathname", async () => {
    for (const path of ["/en-US/account/danger", "/en-US/account/danger.x"]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          method: "POST",
          headers: {
            "next-action": "action-id",
            "x-deskohub-request-pathname": "/en-US/account",
          },
        })
      );

      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(renderedPathname(response)).toBe(path);
      expect(response.cookies.get(localeCookieName)).toBeUndefined();
    }
  });

  test("leaves other renders' request headers alone", async () => {
    for (const request of [
      new NextRequest("https://workspace.example/en-US/reservation/cowork"),
      new NextRequest("https://workspace.example/en-US/checkout/pay", {
        method: "POST",
        headers: { "next-action": "action-id" },
      }),
    ]) {
      const response = await proxy(request);

      expect(response.headers.get("x-middleware-override-headers")).toBeNull();
    }
  });
});

describe("shared referral code hand-off", () => {
  const storedCookieOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith(`${referralCodeCookieName}=`));
  const renderedCookies = (response: Response) =>
    response.headers.get("x-middleware-request-cookie");

  test("hands a shared code to the page's own render without storing it", async () => {
    const response = await proxy(
      new NextRequest(
        "https://workspace.example/cs-CZ/reservation/cowork?ref=RFL12345"
      )
    );

    // The proxy cannot read the referrals flag, so only the gated page
    // remembers the code; the render's gated reader sees it meanwhile.
    expect(storedCookieOf(response)).toBeUndefined();
    expect(renderedCookies(response)).toContain(
      `${referralCodeCookieName}=RFL12345`
    );
  });

  test("normalizes the code's case", async () => {
    const response = await proxy(
      new NextRequest("http://localhost:3000/en-US/account?ref=rfl12345")
    );

    expect(renderedCookies(response)).toContain(
      `${referralCodeCookieName}=RFL12345`
    );
  });

  test("keeps the first shared code when one is already remembered", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/account?ref=RFLSECOND", {
        headers: { cookie: `${referralCodeCookieName}=RFLFIRST1` },
      })
    );

    expect(storedCookieOf(response)).toBeUndefined();
    // The account render receives the request's own cookies, unchanged.
    expect(renderedCookies(response)).toBe(
      `${referralCodeCookieName}=RFLFIRST1`
    );
  });

  test("ignores a value that cannot be a referral code", async () => {
    for (const value of ["", "a", "bad code!", "x".repeat(80)]) {
      const response = await proxy(
        new NextRequest(
          `https://workspace.example/en-US/account?ref=${encodeURIComponent(value)}`
        )
      );
      expect(renderedCookies(response)).toBeNull();
    }
  });

  test.each(
    (
      [
        ["HEAD", { method: "HEAD", headers: {} }],
        ["a non-action POST", { method: "POST", headers: {} }],
        ["an RSC request", { headers: { rsc: "1" } }],
        ["a router prefetch", { headers: { "next-router-prefetch": "1" } }],
        [
          "a segment prefetch",
          { headers: { "next-router-segment-prefetch": "/_tree" } },
        ],
        [
          "a router state request",
          { headers: { "next-router-state-tree": "%5B%22%22%5D" } },
        ],
        ["a speculative prefetch", { headers: { "sec-purpose": "prefetch" } }],
        [
          "a speculative prerender",
          { headers: { "sec-purpose": "prefetch;prerender" } },
        ],
        ["a legacy prefetch", { headers: { purpose: "prefetch" } }],
        ["a subresource fetch", { headers: { "sec-fetch-dest": "empty" } }],
        ["an iframe load", { headers: { "sec-fetch-dest": "iframe" } }],
        [
          "a Server Action",
          { method: "POST", headers: { "next-action": "synthetic-action" } },
        ],
      ] as const
    ).map(([kind, init]) => [kind, init] as const)
  )("never hands a code to %s", async (_kind, init) => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/account?ref=RFL12345", {
        ...init,
        headers: { "accept-language": "en-US", ...init.headers },
      })
    );

    expect(storedCookieOf(response)).toBeUndefined();
    expect(renderedCookies(response)).toBeNull();
  });

  test("hands a code to a top-level document navigation", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/account?ref=RFL12345", {
        headers: {
          "accept-language": "en-US",
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
        },
      })
    );

    expect(renderedCookies(response)).toContain(
      `${referralCodeCookieName}=RFL12345`
    );
    expect(storedCookieOf(response)).toBeUndefined();
  });
});

describe("agent traffic", () => {
  const chatGptUser =
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot";
  const chromeOnMac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

  test("records an agent page load once", async () => {
    const response = await proxy(
      new NextRequest(
        "https://workspace.example/en-US/reservation/status/019edbcf-5026-7ecc-821b-eda46998eaaa?statusToken=synthetic",
        { headers: { "user-agent": chatGptUser, "sec-fetch-dest": "document" } }
      )
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(scheduledAgentPageRequests).toEqual([
      {
        traffic: { category: "ai_user_agent", name: "chatgpt" },
        locale: "en-US",
        pathname:
          "/en-US/reservation/status/019edbcf-5026-7ecc-821b-eda46998eaaa",
      },
    ]);
  });

  test("records nothing for a human page load", async () => {
    await proxy(
      new NextRequest("https://workspace.example/en-US/reservation/cowork", {
        headers: { "user-agent": chromeOnMac, "sec-fetch-dest": "document" },
      })
    );

    expect(scheduledAgentPageRequests).toEqual([]);
  });

  test("ignores a client-sent category on a human page load", async () => {
    await proxy(
      new NextRequest("https://workspace.example/en-US/reservation/cowork", {
        headers: {
          "user-agent": chromeOnMac,
          "sec-fetch-dest": "document",
          "x-deskohub-agent-category": "ai_user_agent",
          "x-deskohub-agent-name": "claude",
        },
      })
    );

    expect(scheduledAgentPageRequests).toEqual([]);
  });

  test("records no page load for an agent's Server Action", async () => {
    await proxy(
      new NextRequest("https://workspace.example/en-US/checkout/pay", {
        method: "POST",
        headers: { "next-action": "action-id", "user-agent": chatGptUser },
      })
    );

    expect(scheduledAgentPageRequests).toEqual([]);
  });

  test.each([
    ["a router request", { rsc: "1" }],
    ["a router prefetch", { "next-router-prefetch": "1" }],
    ["a speculative prefetch", { "sec-purpose": "prefetch" }],
    ["a subresource load", { "sec-fetch-dest": "image" }],
  ])("records nothing for %s", async (_, headers) => {
    await proxy(
      new NextRequest("https://workspace.example/en-US/reservation/cowork", {
        headers: { "user-agent": chatGptUser, ...headers },
      })
    );

    expect(scheduledAgentPageRequests).toEqual([]);
  });

  test("records nothing for a redirect to the localized page", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/reservation/cowork", {
        headers: { "user-agent": chatGptUser, "accept-language": "en-US" },
      })
    );

    expect(response.status).toBe(307);
    expect(scheduledAgentPageRequests).toEqual([]);
  });
});

describe("page Markdown negotiation", () => {
  const markdownAccept = "text/markdown, text/html;q=0.9, */*;q=0.8";
  const browserAccept =
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
  const varyOf = (response: Response) =>
    (response.headers.get("vary") ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase());

  test.each([
    ["/en-US", "/page-markdown/en-US"],
    ["/cs-CZ/contact", "/page-markdown/cs-CZ/contact"],
    [
      "/en-US/terms-and-conditions",
      "/page-markdown/en-US/terms-and-conditions",
    ],
    ["/cs-CZ/reservation/cowork", "/page-markdown/cs-CZ/reservation/cowork"],
  ])(
    "rewrites a public page %s that prefers Markdown to %s",
    async (pathname, routePath) => {
      for (const method of ["GET", "HEAD"]) {
        const response = await proxy(
          new NextRequest(`https://workspace.example${pathname}`, {
            method,
            headers: { accept: markdownAccept },
          })
        );

        expect(response.headers.get("x-middleware-rewrite")).toBe(
          `https://workspace.example${routePath}`
        );
        expect(response.headers.get("location")).toBeNull();
      }
    }
  );

  test.each([
    ["a browser", browserAccept],
    ["any type", "*/*"],
    ["no preference", undefined],
    ["HTML first at equal quality", "text/html, text/markdown"],
    ["Markdown at a lower quality", "text/markdown;q=0.5, text/html"],
  ])("serves the HTML page to %s, varying on Accept", async (_, accept) => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/faq", {
        headers: accept === undefined ? {} : { accept },
      })
    );

    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(varyOf(response)).toContain("accept");
  });

  test("redirects an unprefixed page to its locale before negotiating", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/contact", {
        headers: { accept: markdownAccept, "accept-language": "cs" },
      })
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/cs-CZ/contact"
    );
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  });

  test.each([
    "/en-US/account",
    "/en-US/checkout/pay?state=synthetic",
    "/en-US/reservation/status/019edbcf-5026-7ecc-821b-eda46998eaaa",
    "/en-US/logo",
    "/en-US/cookie-settings",
    "/en-US/account/data-export",
    "/en-US/marketing-preferences/access",
  ])("never rewrites %s, which is not a public page", async (path) => {
    const response = await proxy(
      new NextRequest(`https://workspace.example${path}`, {
        headers: { accept: "text/markdown" },
      })
    );

    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(varyOf(response)).not.toContain("accept");
  });

  test.each([
    ["/en-US/unknown-page", "/page-markdown/en-US/unknown-page"],
    ["/cs-CZ/faq/extra", "/page-markdown/cs-CZ/faq/extra"],
  ])(
    "rewrites %s, which no page serves, to its Markdown 404 at %s",
    async (path, rewrite) => {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          headers: { accept: "text/markdown", "accept-language": "cs" },
        })
      );

      expect(response.headers.get("x-middleware-rewrite")).toBe(
        `https://workspace.example${rewrite}`
      );
    }
  );

  test.each([
    ["a dotted path", "/en-US/no-such-page.html"],
    ["an unknown in-app document", "/en-US/in-app/no-such-document"],
  ])("rewrites %s no page serves to its Markdown 404", async (_case, path) => {
    const response = await proxy(
      new NextRequest(`https://workspace.example${path}`, {
        headers: { accept: "text/markdown" },
      })
    );

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      `https://workspace.example/page-markdown${path}`
    );
  });

  test.each(["/en-US/in-app/privacy-policy", "/en-US/in-app/%70rivacy-policy"])(
    "keeps the known in-app document %s as its page",
    async (path) => {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          headers: { accept: "text/markdown" },
        })
      );

      expect(response.headers.get("x-middleware-rewrite") ?? "").not.toContain(
        "/page-markdown"
      );
    }
  );

  test.each(["/en-US/unknown-page", "/en-US/no-such-page.html"])(
    "varies the HTML 404 of %s on Accept",
    async (path) => {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          headers: { accept: "text/html" },
        })
      );

      expect(response.headers.get("x-middleware-rewrite")).toBeNull();
      expect(varyOf(response)).toContain("accept");
    }
  );

  test("keeps the Markdown 404 of a private path private", async () => {
    const path = "/en-US/auth/missing/path";
    const [html, markdown] = await Promise.all(
      ["text/html", "text/markdown"].map((accept) =>
        proxy(
          new NextRequest(`https://workspace.example${path}`, {
            headers: { accept },
          })
        )
      )
    );

    expect(markdown?.headers.get("x-middleware-rewrite")).toBe(
      `https://workspace.example/page-markdown${path}`
    );
    expect(markdown?.headers.get("cache-control")).toBe(
      html?.headers.get("cache-control")
    );
    expect(markdown?.headers.get("cache-control")).toContain("no-store");
  });

  test.each(["/en-US/admin", "/en-US/admin/bookings"])(
    "passes a signed-in administration page %s through when Markdown is preferred",
    async (path) => {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, {
          headers: { accept: "text/markdown", cookie: sessionCookie },
        })
      );

      expect(response.headers.get("x-middleware-rewrite") ?? "").not.toContain(
        "/page-markdown"
      );
    }
  );

  test("never rewrites the administration", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/admin", {
        headers: { accept: "text/markdown" },
      })
    );

    expect(response.headers.get("x-middleware-rewrite") ?? "").not.toContain(
      "/page-markdown"
    );
  });

  test("passes a Server Action on a public page through", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/en-US/contact", {
        method: "POST",
        headers: { accept: "text/markdown", "next-action": "action-id" },
      })
    );

    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  });

  test("records an agent's Markdown page load", async () => {
    await proxy(
      new NextRequest("https://workspace.example/en-US/faq", {
        headers: {
          accept: "text/markdown",
          "user-agent":
            "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
        },
      })
    );

    expect(scheduledAgentPageRequests).toEqual([
      {
        traffic: { category: "ai_user_agent", name: "chatgpt" },
        locale: "en-US",
        pathname: "/en-US/faq",
      },
    ]);
  });
});

describe("legal documents opened from the app", () => {
  const legalPathnames = [
    "/en-US/privacy-policy",
    "/cs-CZ/marketing-communications",
    "/de-DE/terms-and-conditions",
    "/sk-SK/cookie-policy",
    "/en-US/operating-rules",
  ];
  const varyOf = (response: Response) =>
    (response.headers.get("vary") ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase());

  test.each(legalPathnames)(
    "renders %s?native=1 as the app's variant for page loads and router requests",
    async (pathname) => {
      const [, locale, documentKey] = pathname.split("/");
      for (const init of [
        {},
        { method: "HEAD" },
        { headers: { rsc: "1" } },
        { headers: { rsc: "1", "next-router-prefetch": "1" } },
      ]) {
        const response = await proxy(
          new NextRequest(`https://workspace.example${pathname}?native=1`, init)
        );

        expect(response.headers.get("x-middleware-rewrite")).toBe(
          `https://workspace.example/${locale}/in-app/${documentKey}?native=1`
        );
        expect(response.headers.get("location")).toBeNull();
        expect(varyOf(response)).toContain("accept");
        expect(response.cookies.get(localeCookieName)?.value).toBe(locale);
      }
    }
  );

  test.each([
    ["the site's page", "/en-US/privacy-policy"],
    ["another signal value", "/en-US/privacy-policy?native=0"],
    ["a repeated signal", "/en-US/privacy-policy?native=1&native=1"],
    ["a page other than a legal document", "/en-US/faq?native=1"],
    ["a path below a legal document", "/en-US/privacy-policy/x?native=1"],
  ])("serves %s as usual", async (_, path) => {
    for (const headers of [{}, { rsc: "1" }]) {
      const response = await proxy(
        new NextRequest(`https://workspace.example${path}`, { headers })
      );

      expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    }
  });

  test("keeps the signal through the locale redirect", async () => {
    const response = await proxy(
      new NextRequest("https://workspace.example/privacy-policy?native=1", {
        headers: { "accept-language": "cs" },
      })
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://workspace.example/cs-CZ/privacy-policy?native=1"
    );
  });

  test("still serves Markdown to a request that prefers it", async () => {
    const response = await proxy(
      new NextRequest(
        "https://workspace.example/en-US/privacy-policy?native=1",
        { headers: { accept: "text/markdown" } }
      )
    );

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "https://workspace.example/page-markdown/en-US/privacy-policy"
    );
  });
});
