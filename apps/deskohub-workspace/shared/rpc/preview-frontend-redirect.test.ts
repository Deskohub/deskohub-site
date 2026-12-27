import { getMarketingPreferencesAccessUrl } from "@deskohub/workspace-domain/features/legal/marketing-preferences-access-url";
import "@/shared/testing/workspace-test-env";

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import { desiredPreviewEnvironment } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  backendRevisionHeader,
  previewBackendBranchTag,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  deskohubRepositoryId,
  type PreviewProofTarget,
} from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  type AnonymousCaller,
  Caller,
  CallerContext,
  CampaignUnsubscribeRejected,
  CheckoutRpcs,
  CheckoutStatusUnavailable,
  decodeCallerHeaders,
  EmailPreferencesRpcs,
  MarketingManagementAccessToken,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Redacted } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcGroup, RpcServer } from "effect/rpc";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  originOf,
  syntheticDatabaseUrl,
} from "./preview-cache-receiver.test-utils";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import {
  activeScopedPreviewRedirect,
  scopedReservationStatusUrl,
} from "./preview-frontend-redirect.server";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import {
  makeGate,
  requestFixtures,
} from "./preview-frontend-request.test-utils";
import { own, sibling, updated } from "./preview-frontend-session.test-utils";
import { bindingFor } from "./preview-frontend-startup.test-utils";
import {
  PreviewBackendUnavailable,
  type WorkspacePreviewBinding,
} from "./workspace-backend-preview.server";

const ambientOrigin = "https://confidential-ambient.deskohub.test";
const ambientBypassMarker = "synthetic-ambient-bypass-marker";
const ambientOverrides: Readonly<Record<string, string>> = {
  WORKSPACE_RUNTIME_HOST: "container",
  WORKSPACE_PUBLIC_ORIGIN: ambientOrigin,
  WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: "x-envoy-external-address",
  EMAIL_API_KEY: "synthetic-email-delivery-key",
  VERCEL_ENV: "preview",
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  VERCEL_URL: "wrong-ambient-preview.vercel.app",
  VERCEL_PROJECT_PRODUCTION_URL: "prod-ambient.deskohub.test",
  VERCEL_AUTOMATION_BYPASS_SECRET: ambientBypassMarker,
  WORKSPACE_CHECKOUT_TRANSPORT: "local",
  WORKSPACE_EMAIL_PREFERENCES_TRANSPORT: "local",
};
const originalAmbientEnv = new Map<string, string | undefined>();
for (const [key, value] of Object.entries(ambientOverrides)) {
  originalAmbientEnv.set(key, process.env[key]);
  process.env[key] = value;
}

const { checkoutPaymentReturnGet, handleCheckoutPaymentReturn } = await import(
  "@/features/checkout/backend/checkout/checkout-payment-return-route.server"
);
const { GET: unsubscribeGet, POST: unsubscribePost } = await import(
  "@/app/api/email-campaigns/unsubscribe/route"
);

const originalDatabase = WorkspaceDatabase.Default;
const originalReservations = WorkspaceReservationRepository.Live;

afterAll(() => {
  for (const [key, value] of originalAmbientEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

afterEach(() => {
  WorkspaceDatabase.Default = originalDatabase;
  WorkspaceReservationRepository.Live = originalReservations;
});

const { disposables, openBootSession } = requestFixtures();

const paymentReturnRpc = CheckoutRpcs.requests.get(
  "Checkout.paymentReturnDestination"
);
if (paymentReturnRpc?._tag !== "Checkout.paymentReturnDestination") {
  throw new Error("Missing Checkout.paymentReturnDestination RPC definition");
}
const RedirectPreviewRpcs = EmailPreferencesRpcs.merge(
  RpcGroup.make(paymentReturnRpc)
);

const callerLayer = Layer.succeed(CallerContext)((effect, { headers }) =>
  decodeCallerHeaders(headers).pipe(
    Effect.flatMap((value) => Effect.provideService(effect, Caller, value))
  )
);

const apiEnvFor = (expected: PreviewProofTarget) => {
  const { resources, version } = desiredPreviewEnvironment({
    repository_id: deskohubRepositoryId,
    pr_number: expected.prNumber,
    head_ref: expected.headRef,
    head_sha: expected.commitSha,
  });
  const tag = version.revision_tag;
  const service = resources.services.api;
  return {
    K_SERVICE: service,
    K_REVISION: `${service}-${tag}`,
    WORKSPACE_SERVICE_ROLE: "api",
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PREVIEW_COMMIT_SHA: expected.commitSha,
    WORKSPACE_PREVIEW_DEPLOYMENT_ID: expected.deploymentId,
    WORKSPACE_PREVIEW_BRANCH_TAG: previewBackendBranchTag(expected.headRef),
    WORKSPACE_PREVIEW_NEON_BRANCH_ID: expected.neonBranchId,
    WORKSPACE_PREVIEW_DATABASE_ENDPOINT: expected.databaseEndpoint,
    WORKSPACE_PREVIEW_WORKER_ORIGIN: resources.service_origins[
      "tasks-worker"
    ].replace("https://", `https://${tag}---`),
  };
};

interface RedirectRpcBehavior {
  paymentReturn: (
    payload: {
      readonly orderId: string;
      readonly passReturnTarget?: "native-app" | "web-app";
    },
    caller: AnonymousCaller
  ) => Effect.Effect<
    { readonly destination?: string },
    CheckoutStatusUnavailable
  >;
  openPreferences: (
    payload: { readonly token: string },
    caller: AnonymousCaller
  ) => Effect.Effect<
    { readonly accessToken: typeof MarketingManagementAccessToken.Type },
    CampaignUnsubscribeRejected
  >;
}

const openRedirectSession = async (
  expected: PreviewProofTarget,
  records: ReturnType<typeof recordsFor>,
  initialBehavior: Partial<RedirectRpcBehavior> = {}
) => {
  const paymentReturnCalls: Array<{
    readonly orderId: string;
    readonly passReturnTarget?: "native-app" | "web-app";
    readonly locale: string;
  }> = [];
  const preferencesCalls: Array<{
    readonly token: string;
    readonly locale: string;
  }> = [];
  const behavior: RedirectRpcBehavior = {
    paymentReturn: initialBehavior.paymentReturn ?? (() => Effect.succeed({})),
    openPreferences:
      initialBehavior.openPreferences ??
      (() => Effect.fail(new CampaignUnsubscribeRejected())),
  };

  const handlers = RedirectPreviewRpcs.toLayer({
    "Checkout.paymentReturnDestination": (payload) =>
      Effect.gen(function* () {
        const caller = yield* Caller;
        paymentReturnCalls.push({
          orderId: payload.orderId,
          ...(payload.passReturnTarget && {
            passReturnTarget: payload.passReturnTarget,
          }),
          locale: caller.locale,
        });
        return yield* behavior.paymentReturn(payload, caller);
      }),
    "EmailPreferences.openPreferences": (payload) =>
      Effect.gen(function* () {
        const caller = yield* Caller;
        preferencesCalls.push({
          token: payload.token,
          locale: caller.locale,
        });
        return yield* behavior.openPreferences(payload, caller);
      }),
    "EmailPreferences.unsubscribeOneClick": () => Effect.succeed("withdrawn"),
  });

  const api = HttpRouter.toWebHandler(
    previewApiRoutes(
      {
        expected,
        env: apiEnvFor(expected),
        databaseUrl: Redacted.make(syntheticDatabaseUrl),
      },
      (path) =>
        RpcServer.layerHttp({
          group: RedirectPreviewRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              callerLayer,
              handlers,
              WorkspaceRpcSerialization,
              HttpServer.layerServices
            )
          )
        )
    ),
    { disableLogger: true }
  );
  disposables.push(() => api.dispose());

  const world = bootWorld(expected, records);
  world.provider.answer = (request) => api.handler(request);
  const { session, close } = await openBootSession(world);
  return {
    origin: originOf(expected),
    session,
    close,
    world,
    behavior,
    paymentReturnCalls,
    preferencesCalls,
  };
};

const signedTokenFor = (label: string) =>
  `${Buffer.from(JSON.stringify([`send-${label}`, `customer-${label}`])).toString("base64url")}.${"s".repeat(43)}`;

const managementTokenFor = (char: string) =>
  MarketingManagementAccessToken.make(char.repeat(43));

const assertNoAmbientLeak = (location: string) => {
  expect(location).not.toContain(ambientOrigin);
  expect(location).not.toContain("wrong-ambient-preview.vercel.app");
  expect(location).not.toContain("prod-ambient.deskohub.test");
  expect(location).not.toContain(ambientBypassMarker);
  const parsed = new URL(location);
  expect(parsed.searchParams.has("x-vercel-protection-bypass")).toBe(false);
  expect(parsed.searchParams.has("x-vercel-set-bypass-cookie")).toBe(false);
};

const forbidLocalDatabase = () => {
  const unexpectedLocalBuild = mock(() =>
    Effect.die("Scoped preview redirect must not open local database services.")
  );
  WorkspaceDatabase.Default = Layer.effect(
    WorkspaceDatabase,
    Effect.suspend(unexpectedLocalBuild)
  );
  WorkspaceReservationRepository.Live = Layer.effect(
    WorkspaceReservationRepository,
    Effect.suspend(unexpectedLocalBuild)
  );
  return unexpectedLocalBuild;
};

describe("scoped preview frontend redirects", () => {
  test("does not unsubscribe when the request ends during the API probe", async () => {
    const world = bootWorld(own, recordsFor(bindingFor(own)));
    const { session } = await openBootSession(world);
    const answer = world.provider.answer;
    const probed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    world.provider.answer = async (request) => {
      const response = await answer(request);
      if (request.method === "GET") {
        probed.resolve();
        await resume.promise;
      }
      return response;
    };

    const url = new URL("/api/email-campaigns/unsubscribe", originOf(own));
    url.searchParams.set("token", signedTokenFor("detached"));
    const oneClick = () =>
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      });
    const request = oneClick();
    const { pending } = await withPreviewFrontendSession(
      session,
      request,
      async () => {
        const pending = unsubscribePost(request);
        await probed.promise;
        return { pending };
      }
    );
    resume.resolve();
    const response = await pending;
    expect(world.api.unsubscribed).toEqual([]);
    expect(world.envelopes.map(({ method }) => method)).toEqual(["GET"]);
    expect(response.status).toBe(503);

    const fresh = oneClick();
    const accepted = await withPreviewFrontendSession(session, fresh, () =>
      unsubscribePost(fresh)
    );
    expect(accepted.status).toBe(200);
    expect(world.api.unsubscribed).toHaveLength(1);
  });

  test("redirects payment return web fallback and unsubscribe GET to the active scoped origin without ambient settings or bypass parameters", async () => {
    const unexpectedLocal = forbidLocalDatabase();
    const records = recordsFor(bindingFor(own));
    const accessToken = managementTokenFor("A");
    const validUnsubscribeToken = signedTokenFor("own");
    const target = await openRedirectSession(own, records, {
      openPreferences: ({ token }) =>
        token === validUnsubscribeToken
          ? Effect.succeed({ accessToken })
          : Effect.fail(new CampaignUnsubscribeRejected()),
    });

    // 1. Payment return web fallback (success, cancelled, unknown/untrusted outcome, query bypass ignored).
    for (const [search, expectedSearch] of [
      [
        "?outcome=success&x-vercel-protection-bypass=leaked",
        "?outcome=success",
      ],
      ["?outcome=cancelled", "?outcome=cancelled"],
      ["?outcome=untrusted&paymentid=synthetic", ""],
    ] as const) {
      const request = new Request(
        `${target.origin}/cs-CZ/checkout/pay/return/order-own${search}`,
        {
          headers: {
            host: "spoofed.example.test",
            "x-forwarded-host": "spoofed.example.test",
            cookie: "synthetic-session=1",
          },
        }
      );
      const response = await withPreviewFrontendSession(
        target.session,
        request,
        () =>
          checkoutPaymentReturnGet(request, {
            params: Promise.resolve({ locale: "cs-CZ", orderId: "order-own" }),
          })
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.has("set-cookie")).toBe(false);
      const location = response.headers.get("location") ?? "";
      assertNoAmbientLeak(location);
      expect(location).toBe(
        `${target.origin}/cs-CZ/reservation/status/order-own${expectedSearch}`
      );
    }

    // 2. Payment return preserves native-app, web-app, and pass purchase app destinations inside the active scope.
    const passOrderId = crypto.randomUUID();
    const appCases = [
      {
        orderId: "order-app",
        search: "?outcome=success",
        destination: "deskohub://reservations/order-app?after=payment",
      },
      {
        orderId: "order-app",
        search: "?outcome=success",
        destination: `${target.origin}/app/reservations/order-app?after=payment`,
      },
      {
        orderId: passOrderId,
        search: "?outcome=success&passReturnTarget=native-app",
        destination: `deskohub://passes/purchases/${passOrderId}?after=payment`,
      },
    ];
    for (const appCase of appCases) {
      target.behavior.paymentReturn = () =>
        Effect.succeed({ destination: appCase.destination });
      const request = new Request(
        `${target.origin}/en-US/checkout/pay/return/${appCase.orderId}${appCase.search}`
      );
      const response = await withPreviewFrontendSession(
        target.session,
        request,
        () =>
          checkoutPaymentReturnGet(request, {
            params: Promise.resolve({
              locale: "en-US",
              orderId: appCase.orderId,
            }),
          })
      );
      expect(response.status).toBe(307);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(response.headers.get("location")).toBe(appCase.destination);
    }

    // 3. Active session payment return soft-falls back to the active scoped origin on RPC outage.
    target.behavior.paymentReturn = () =>
      Effect.fail(new CheckoutStatusUnavailable());
    const softFailRequest = new Request(
      `${target.origin}/de-DE/checkout/pay/return/order-soft?outcome=cancelled`
    );
    const softFailResponse = await withPreviewFrontendSession(
      target.session,
      softFailRequest,
      () =>
        checkoutPaymentReturnGet(softFailRequest, {
          params: Promise.resolve({ locale: "de-DE", orderId: "order-soft" }),
        })
    );
    expect(softFailResponse.status).toBe(307);
    expect(softFailResponse.headers.get("cache-control")).toBe(
      "private, no-store"
    );
    expect(softFailResponse.headers.get("referrer-policy")).toBe("no-referrer");
    const softLocation = softFailResponse.headers.get("location") ?? "";
    assertNoAmbientLeak(softLocation);
    expect(softLocation).toBe(
      `${target.origin}/de-DE/reservation/status/order-soft?outcome=cancelled`
    );

    // 4. Unsubscribe GET redirects to active scoped origin with resolved locale and revision proof, no bypass.
    const unsubRequest = new Request(
      `${target.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(validUnsubscribeToken)}`,
      {
        headers: {
          "accept-language": "de-DE",
          cookie: "PARAGLIDE_LOCALE=sk-SK; unrelated=ignored",
        },
      }
    );
    const unsubResponse = await withPreviewFrontendSession(
      target.session,
      unsubRequest,
      () => unsubscribeGet(unsubRequest)
    );
    expect(unsubResponse.status).toBe(303);
    expect(unsubResponse.headers.get(backendRevisionHeader)).toBe(
      own.commitSha
    );
    expect(unsubResponse.headers.has("set-cookie")).toBe(false);
    const unsubLocation = unsubResponse.headers.get("location") ?? "";
    assertNoAmbientLeak(unsubLocation);
    expect(unsubLocation).toBe(
      `${target.origin}/sk-SK/marketing-preferences/access?token=${encodeURIComponent(accessToken)}`
    );

    // 5. Unsubscribe POST keeps one-click behavior and revision header intact.
    const oneClickRequest = new Request(
      `${target.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(validUnsubscribeToken)}`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      }
    );
    const oneClickResponse = await withPreviewFrontendSession(
      target.session,
      oneClickRequest,
      () => unsubscribePost(oneClickRequest)
    );
    expect(oneClickResponse.status).toBe(200);
    expect(oneClickResponse.headers.get(backendRevisionHeader)).toBe(
      own.commitSha
    );
    expect(await oneClickResponse.json()).toEqual({ status: "unsubscribed" });

    // 6. Unsubscribe GET preserves RPC grant checks and 400 semantics without leaking code or redirecting.
    const rejectedToken = signedTokenFor("rejected");
    const rejectedRequest = new Request(
      `${target.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(rejectedToken)}`
    );
    const rejectedResponse = await withPreviewFrontendSession(
      target.session,
      rejectedRequest,
      () => unsubscribeGet(rejectedRequest)
    );
    expect(rejectedResponse.status).toBe(400);
    expect(rejectedResponse.headers.has("location")).toBe(false);
    expect(await rejectedResponse.json()).toEqual({
      error: "This unsubscribe link is invalid.",
    });

    const malformedRequest = new Request(
      `${target.origin}/api/email-campaigns/unsubscribe?token=malformed`
    );
    const malformedResponse = await withPreviewFrontendSession(
      target.session,
      malformedRequest,
      () => unsubscribeGet(malformedRequest)
    );
    expect(malformedResponse.status).toBe(400);
    expect(malformedResponse.headers.has("location")).toBe(false);

    // 7. Unsubscribe GET maps upstream outage in an active preview session to 503 with no Location.
    target.behavior.openPreferences = () =>
      Effect.die(new Error("Synthetic upstream outage"));
    const outageRequest = new Request(
      `${target.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(validUnsubscribeToken)}`
    );
    const outageResponse = await withPreviewFrontendSession(
      target.session,
      outageRequest,
      () => unsubscribeGet(outageRequest)
    );
    expect(outageResponse.status).toBe(503);
    expect(outageResponse.headers.has("location")).toBe(false);
    expect(outageResponse.headers.has(backendRevisionHeader)).toBe(false);
    expect(await outageResponse.json()).toEqual({
      error: "Email preferences are temporarily unavailable.",
    });

    // 8. Payment return still rejects invalid params with 404 before RPC.
    const invalidParamsRequest = new Request(
      `${target.origin}/fr-FR/checkout/pay/return/order-own`
    );
    const invalidParamsResponse = await withPreviewFrontendSession(
      target.session,
      invalidParamsRequest,
      () =>
        checkoutPaymentReturnGet(invalidParamsRequest, {
          params: Promise.resolve({ locale: "fr-FR", orderId: "order-own" }),
        })
    );
    expect(invalidParamsResponse.status).toBe(404);
    expect(unexpectedLocal).not.toHaveBeenCalled();
  });

  test("isolates concurrent independent preview sessions for both payment return and unsubscribe redirects", async () => {
    const unexpectedLocal = forbidLocalDatabase();
    const records = recordsFor(
      bindingFor(own),
      bindingFor(sibling),
      bindingFor(updated)
    );
    const tokenOne = signedTokenFor("one");
    const tokenTwo = signedTokenFor("two");
    const accessOne = managementTokenFor("B");
    const accessTwo = managementTokenFor("C");

    const waitPaymentOverlap = makeGate();
    const waitPreferencesOverlap = makeGate();

    const first = await openRedirectSession(own, records, {
      paymentReturn: () =>
        Effect.promise(async () => {
          await waitPaymentOverlap();
          return {};
        }),
      openPreferences: ({ token }) =>
        Effect.promise(async () => {
          await waitPreferencesOverlap();
          if (token !== tokenOne) {
            throw new Error("unexpected token on first session");
          }
          return { accessToken: accessOne };
        }),
    });
    const second = await openRedirectSession(sibling, records, {
      paymentReturn: () =>
        Effect.promise(async () => {
          await waitPaymentOverlap();
          return {};
        }),
      openPreferences: ({ token }) =>
        Effect.promise(async () => {
          await waitPreferencesOverlap();
          if (token !== tokenTwo) {
            throw new Error("unexpected token on second session");
          }
          return { accessToken: accessTwo };
        }),
    });
    const replacement = await openRedirectSession(updated, records, {
      openPreferences: () =>
        Effect.succeed({ accessToken: managementTokenFor("D") }),
    });

    const firstPayReq = new Request(
      `${first.origin}/en-US/checkout/pay/return/order-first?outcome=success`
    );
    const secondPayReq = new Request(
      `${second.origin}/cs-CZ/checkout/pay/return/order-second?outcome=cancelled`
    );
    const [firstPayRes, secondPayRes] = await Promise.all([
      withPreviewFrontendSession(first.session, firstPayReq, () =>
        checkoutPaymentReturnGet(firstPayReq, {
          params: Promise.resolve({ locale: "en-US", orderId: "order-first" }),
        })
      ),
      withPreviewFrontendSession(second.session, secondPayReq, () =>
        checkoutPaymentReturnGet(secondPayReq, {
          params: Promise.resolve({ locale: "cs-CZ", orderId: "order-second" }),
        })
      ),
    ]);

    const firstPayLoc = firstPayRes.headers.get("location") ?? "";
    const secondPayLoc = secondPayRes.headers.get("location") ?? "";
    assertNoAmbientLeak(firstPayLoc);
    assertNoAmbientLeak(secondPayLoc);
    expect(firstPayLoc).toBe(
      `${first.origin}/en-US/reservation/status/order-first?outcome=success`
    );
    expect(secondPayLoc).toBe(
      `${second.origin}/cs-CZ/reservation/status/order-second?outcome=cancelled`
    );

    const firstUnsubReq = new Request(
      `${first.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(tokenOne)}`,
      { headers: { "accept-language": "en-US" } }
    );
    const secondUnsubReq = new Request(
      `${second.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(tokenTwo)}`,
      { headers: { "accept-language": "de-DE" } }
    );
    const [firstUnsubRes, secondUnsubRes] = await Promise.all([
      withPreviewFrontendSession(first.session, firstUnsubReq, () =>
        unsubscribeGet(firstUnsubReq)
      ),
      withPreviewFrontendSession(second.session, secondUnsubReq, () =>
        unsubscribeGet(secondUnsubReq)
      ),
    ]);

    expect(firstUnsubRes.status).toBe(303);
    expect(secondUnsubRes.status).toBe(303);
    expect(firstUnsubRes.headers.get(backendRevisionHeader)).toBe(
      own.commitSha
    );
    expect(secondUnsubRes.headers.get(backendRevisionHeader)).toBe(
      sibling.commitSha
    );
    const firstUnsubLoc = firstUnsubRes.headers.get("location") ?? "";
    const secondUnsubLoc = secondUnsubRes.headers.get("location") ?? "";
    assertNoAmbientLeak(firstUnsubLoc);
    assertNoAmbientLeak(secondUnsubLoc);
    expect(firstUnsubLoc).toBe(
      `${first.origin}/en-US/marketing-preferences/access?token=${encodeURIComponent(accessOne)}`
    );
    expect(secondUnsubLoc).toBe(
      `${second.origin}/de-DE/marketing-preferences/access?token=${encodeURIComponent(accessTwo)}`
    );

    // Replacement deployment session uses its own distinct origin and revision.
    const replacementReq = new Request(
      `${replacement.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(tokenOne)}`,
      { headers: { "accept-language": "cs-CZ" } }
    );
    const replacementRes = await withPreviewFrontendSession(
      replacement.session,
      replacementReq,
      () => unsubscribeGet(replacementReq)
    );
    expect(replacementRes.status).toBe(303);
    expect(replacementRes.headers.get(backendRevisionHeader)).toBe(
      updated.commitSha
    );
    expect(replacementRes.headers.get("location")).toBe(
      `${replacement.origin}/cs-CZ/marketing-preferences/access?token=${encodeURIComponent(managementTokenFor("D"))}`
    );
    expect(unexpectedLocal).not.toHaveBeenCalled();
  });

  test("fails closed without ambient fallback on escaped scopes, mid-request closes, and sessions closing during lookup", async () => {
    const unexpectedLocal = forbidLocalDatabase();
    const records = recordsFor(bindingFor(own));
    const token = signedTokenFor("closing");
    const accessToken = managementTokenFor("E");

    // 1. Escaped async callbacks after scope exits must fail closed with 503 and no Location.
    const escapedTarget = await openRedirectSession(own, records, {
      openPreferences: () => Effect.succeed({ accessToken }),
    });
    const payReq = new Request(
      `${escapedTarget.origin}/en-US/checkout/pay/return/order-escaped?outcome=success`
    );
    const unsubReq = new Request(
      `${escapedTarget.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(token)}`
    );
    let releaseEscaped: (() => void) | undefined;
    const escapedGate = new Promise<void>((resolve) => {
      releaseEscaped = resolve;
    });
    let escapedPay: Promise<Response> | undefined;
    let escapedUnsub: Promise<Response> | undefined;
    await withPreviewFrontendSession(
      escapedTarget.session,
      payReq,
      async () => {
        escapedPay = escapedGate.then(() =>
          checkoutPaymentReturnGet(payReq, {
            params: Promise.resolve({
              locale: "en-US",
              orderId: "order-escaped",
            }),
          })
        );
        escapedUnsub = escapedGate.then(() => unsubscribeGet(unsubReq));
      }
    );
    releaseEscaped?.();
    if (!escapedPay || !escapedUnsub) {
      throw new Error("Expected escaped callbacks");
    }
    const escapedPayRes = await escapedPay;
    expect(escapedPayRes.status).toBe(503);
    expect(escapedPayRes.headers.has("location")).toBe(false);
    expect(escapedPayRes.headers.get("cache-control")).toBe(
      "private, no-store"
    );
    expect(escapedPayRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(escapedPayRes.headers.has("set-cookie")).toBe(false);

    const escapedUnsubRes = await escapedUnsub;
    expect(escapedUnsubRes.status).toBe(503);
    expect(escapedUnsubRes.headers.has("location")).toBe(false);
    expect(escapedUnsubRes.headers.has(backendRevisionHeader)).toBe(false);
    expect(await escapedUnsubRes.json()).toEqual({
      error: "Email preferences are temporarily unavailable.",
    });

    // 2. Session closed before route invocation inside an already entered scope fails closed without RPC.
    const preCloseTarget = await openRedirectSession(own, records, {
      openPreferences: () => Effect.succeed({ accessToken }),
    });
    const preClosePayReq = new Request(
      `${preCloseTarget.origin}/en-US/checkout/pay/return/order-preclose?outcome=success`
    );
    const preCloseUnsubReq = new Request(
      `${preCloseTarget.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(token)}`
    );
    await withPreviewFrontendSession(
      preCloseTarget.session,
      preClosePayReq,
      async () => {
        await preCloseTarget.close();
        const closedPay = await checkoutPaymentReturnGet(preClosePayReq, {
          params: Promise.resolve({
            locale: "en-US",
            orderId: "order-preclose",
          }),
        });
        expect(closedPay.status).toBe(503);
        expect(closedPay.headers.has("location")).toBe(false);
        const closedUnsub = await unsubscribeGet(preCloseUnsubReq);
        expect(closedUnsub.status).toBe(503);
        expect(closedUnsub.headers.has("location")).toBe(false);
        expect(closedUnsub.headers.has(backendRevisionHeader)).toBe(false);
      }
    );
    expect(preCloseTarget.paymentReturnCalls).toEqual([]);
    expect(preCloseTarget.preferencesCalls).toEqual([]);

    // 3. Session closing DURING payment return lookup (web fallback) fails closed with 503.
    const webCloseStarted = Promise.withResolvers<void>();
    const webCloseRelease = Promise.withResolvers<void>();
    const webCloseTarget = await openRedirectSession(own, records, {
      paymentReturn: () =>
        Effect.promise(async () => {
          webCloseStarted.resolve();
          await webCloseRelease.promise;
          return {};
        }),
    });
    const webCloseReq = new Request(
      `${webCloseTarget.origin}/en-US/checkout/pay/return/order-mid-web?outcome=success`
    );
    const webClosePending = withPreviewFrontendSession(
      webCloseTarget.session,
      webCloseReq,
      () =>
        checkoutPaymentReturnGet(webCloseReq, {
          params: Promise.resolve({
            locale: "en-US",
            orderId: "order-mid-web",
          }),
        })
    );
    await webCloseStarted.promise;
    await webCloseTarget.close();
    webCloseRelease.resolve();
    const webCloseRes = await webClosePending;
    expect(webCloseRes.status).toBe(503);
    expect(webCloseRes.headers.has("location")).toBe(false);
    expect(webCloseRes.headers.get("cache-control")).toBe("private, no-store");
    expect(webCloseRes.headers.get("referrer-policy")).toBe("no-referrer");

    // 4. Session closing DURING payment return lookup (app destination) also fails closed with 503.
    const appCloseStarted = Promise.withResolvers<void>();
    const appCloseRelease = Promise.withResolvers<void>();
    const appCloseTarget = await openRedirectSession(own, records, {
      paymentReturn: () =>
        Effect.promise(async () => {
          appCloseStarted.resolve();
          await appCloseRelease.promise;
          return {
            destination: "deskohub://reservations/order-mid-app?after=payment",
          };
        }),
    });
    const appCloseReq = new Request(
      `${appCloseTarget.origin}/en-US/checkout/pay/return/order-mid-app?outcome=success`
    );
    const appClosePending = withPreviewFrontendSession(
      appCloseTarget.session,
      appCloseReq,
      () =>
        checkoutPaymentReturnGet(appCloseReq, {
          params: Promise.resolve({
            locale: "en-US",
            orderId: "order-mid-app",
          }),
        })
    );
    await appCloseStarted.promise;
    await appCloseTarget.close();
    appCloseRelease.resolve();
    const appCloseRes = await appClosePending;
    expect(appCloseRes.status).toBe(503);
    expect(appCloseRes.headers.has("location")).toBe(false);

    // 5. Session closing DURING payment return lookup when lookup fails softly still fails closed with 503.
    const softCloseStarted = Promise.withResolvers<void>();
    const softCloseRelease = Promise.withResolvers<void>();
    const softCloseTarget = await openRedirectSession(own, records, {
      paymentReturn: () =>
        Effect.promise(async () => {
          softCloseStarted.resolve();
          await softCloseRelease.promise;
        }).pipe(Effect.andThen(Effect.fail(new CheckoutStatusUnavailable()))),
    });
    const softCloseReq = new Request(
      `${softCloseTarget.origin}/en-US/checkout/pay/return/order-mid-soft?outcome=cancelled`
    );
    const softClosePending = withPreviewFrontendSession(
      softCloseTarget.session,
      softCloseReq,
      () =>
        checkoutPaymentReturnGet(softCloseReq, {
          params: Promise.resolve({
            locale: "en-US",
            orderId: "order-mid-soft",
          }),
        })
    );
    await softCloseStarted.promise;
    await softCloseTarget.close();
    softCloseRelease.resolve();
    const softCloseRes = await softClosePending;
    expect(softCloseRes.status).toBe(503);
    expect(softCloseRes.headers.has("location")).toBe(false);

    // 6. Session closing DURING unsubscribe openPreferences lookup fails closed with 503.
    const unsubCloseStarted = Promise.withResolvers<void>();
    const unsubCloseRelease = Promise.withResolvers<void>();
    const unsubCloseTarget = await openRedirectSession(own, records, {
      openPreferences: () =>
        Effect.promise(async () => {
          unsubCloseStarted.resolve();
          await unsubCloseRelease.promise;
          return { accessToken };
        }),
    });
    const unsubCloseReq = new Request(
      `${unsubCloseTarget.origin}/api/email-campaigns/unsubscribe?token=${encodeURIComponent(token)}`
    );
    const unsubClosePending = withPreviewFrontendSession(
      unsubCloseTarget.session,
      unsubCloseReq,
      () => unsubscribeGet(unsubCloseReq)
    );
    await unsubCloseStarted.promise;
    await unsubCloseTarget.close();
    unsubCloseRelease.resolve();
    const unsubCloseRes = await unsubClosePending;
    expect(unsubCloseRes.status).toBe(503);
    expect(unsubCloseRes.headers.has("location")).toBe(false);
    expect(unsubCloseRes.headers.has(backendRevisionHeader)).toBe(false);
    expect(await unsubCloseRes.json()).toEqual({
      error: "Email preferences are temporarily unavailable.",
    });

    expect(unexpectedLocal).not.toHaveBeenCalled();
  });

  test("rejects detached installed bindings, mismatched bindings, and encodes scoped URL segments safely", async () => {
    const records = recordsFor(bindingFor(own), bindingFor(sibling));
    const first = await openRedirectSession(own, records);
    const second = await openRedirectSession(sibling, records);

    const firstBinding = await withPreviewFrontendSession(
      first.session,
      new Request(`${first.origin}/en-US/account`),
      async () => {
        const resolved = await Effect.runPromise(activeScopedPreviewRedirect());
        expect(Option.isSome(resolved)).toBe(true);
        if (Option.isNone(resolved)) {
          throw new Error("Expected active scoped redirect");
        }
        expect(resolved.value.origin.origin).toBe(first.origin);
        return resolved.value.binding;
      }
    );

    // Detached installed binding outside any scope must fail closed.
    for (const detached of [
      firstBinding,
      { ...firstBinding },
      structuredClone(firstBinding),
    ]) {
      const failure = await Effect.runPromise(
        activeScopedPreviewRedirect(detached).pipe(Effect.flip)
      );
      expect(failure).toBeInstanceOf(PreviewBackendUnavailable);
      expect(failure.reason).toBe("authorization");
    }

    // Mismatched or cloned binding inside another active scope must fail closed.
    await withPreviewFrontendSession(
      second.session,
      new Request(`${second.origin}/en-US/account`),
      async () => {
        const current = await Effect.runPromise(activeScopedPreviewRedirect());
        if (Option.isNone(current)) {
          throw new Error("Expected active sibling scope");
        }
        const badBindings: WorkspacePreviewBinding[] = [
          firstBinding,
          { ...current.value.binding },
          { ...current.value.binding, commitSha: "e".repeat(40) },
        ];
        for (const bad of badBindings) {
          const failure = await Effect.runPromise(
            activeScopedPreviewRedirect(bad).pipe(Effect.flip)
          );
          expect(failure).toBeInstanceOf(PreviewBackendUnavailable);
          expect(failure.reason).toBe("authorization");
        }
      }
    );

    // Unscoped call without an installed binding returns Option.none().
    const unscoped = await Effect.runPromise(activeScopedPreviewRedirect());
    expect(Option.isNone(unscoped)).toBe(true);

    // URL builders stay pinned to the scoped origin without bypass parameters.
    const scopedOrigin = new URL(first.origin);
    const statusWithInjection = scopedReservationStatusUrl(scopedOrigin, {
      locale: "en-US",
      orderId: "../evil?x=1#frag",
      outcome: "success",
    });
    expect(statusWithInjection.origin).toBe(first.origin);
    expect(statusWithInjection.pathname).toBe(
      "/en-US/reservation/status/..%2Fevil%3Fx%3D1%23frag"
    );
    expect(statusWithInjection.search).toBe("?outcome=success");
    expect(statusWithInjection.hash).toBe("");
    assertNoAmbientLeak(statusWithInjection.href);

    const statusUnknown = scopedReservationStatusUrl(scopedOrigin, {
      locale: "cs-CZ",
      orderId: "order-1",
      outcome: "unknown",
    });
    expect(statusUnknown.href).toBe(
      `${first.origin}/cs-CZ/reservation/status/order-1`
    );

    const prefsLocalized = getMarketingPreferencesAccessUrl(
      "a+b/c",
      scopedOrigin,
      { locale: "de-DE" }
    );
    assertNoAmbientLeak(prefsLocalized);
    expect(prefsLocalized).toBe(
      `${first.origin}/de-DE/marketing-preferences/access?token=a%2Bb%2Fc`
    );

    const prefsUnlocalized = getMarketingPreferencesAccessUrl(
      "a+b/c",
      scopedOrigin
    );
    assertNoAmbientLeak(prefsUnlocalized);
    expect(prefsUnlocalized).toBe(
      `${first.origin}/marketing-preferences/access?token=a%2Bb%2Fc`
    );
  });

  test("preserves unscoped ambient origin and bypass compatibility outside a preview session", async () => {
    const unusedDatabase = Layer.effect(
      WorkspaceDatabase,
      Effect.sync(() => ({
        get db(): never {
          throw new Error("Unscoped synthetic test must not read db.");
        },
        transaction: () =>
          Effect.die(
            new Error("Unscoped synthetic test must not open a transaction.")
          ),
      }))
    );
    const reservations = Layer.mock(WorkspaceReservationRepository, {
      findPaymentReturnTarget: () => Effect.succeed(undefined),
    });

    const unscopedResponse = await handleCheckoutPaymentReturn(
      new Request(
        "https://deskohub.test/en-US/checkout/pay/return/order-unscoped?outcome=success"
      ),
      {
        params: Promise.resolve({ locale: "en-US", orderId: "order-unscoped" }),
      }
    ).pipe(
      Effect.provide(Layer.merge(reservations, unusedDatabase)),
      Effect.runPromise
    );

    expect(unscopedResponse.status).toBe(307);
    expect(unscopedResponse.headers.get("location")).toBe(
      `${ambientOrigin}/en-US/reservation/status/order-unscoped?outcome=success&x-vercel-protection-bypass=${ambientBypassMarker}&x-vercel-set-bypass-cookie=true`
    );
  });
});
