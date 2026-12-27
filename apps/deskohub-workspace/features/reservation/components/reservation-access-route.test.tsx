import "@/shared/polyfills/temporal";

import { afterEach, describe, expect, mock, test } from "bun:test";
import type {
  AnonymousCaller,
  ReservationAccessState,
} from "@deskohub/workspace-rpc";
import { Context, Effect, Layer } from "effect";
import { prerender } from "react-dom/static";
import { type OrderKind, orderIdSchema } from "@/features/order";
import { getUnlimitedAccessCookieName } from "@/features/passes/backend/unlimited-access-capability";
import type { UnlimitedAccessView } from "@/features/passes/unlimited-access";
import { getReservationAccessCookieName } from "@/features/reservation/backend/reservation-access-cookie";
import { getReservationInvitationCookieName } from "@/features/reservation/backend/reservation-invitation-capability";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import type { WorkspacePreviewBinding } from "@/shared/rpc/workspace-backend-preview.server";
import { plainDateStringSchema } from "@/shared/utils/temporal";

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  connection: () => Promise.resolve(),
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve("en-US"),
}));

/** What `notFound` throws. */
class NotFoundSignal extends Error {}
class RedirectSignal extends Error {}
const navigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...navigation,
  notFound: () => {
    throw new NotFoundSignal("Not found");
  },
  redirect: (path: string) => {
    throw new RedirectSignal(path);
  },
}));

const nextHeaders = await import("next/headers");
const requestCookies = new Map<string, string>();
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: () =>
    Promise.resolve({
      get: (name: string) => {
        const value = requestCookies.get(name);
        return value === undefined ? undefined : { value };
      },
    }),
  headers: () => Promise.resolve(new Headers()),
}));

let rpcAccess: typeof ReservationAccessState.Type | undefined;
const rpcReads: string[] = [];
const transport = await import("@/shared/rpc/workspace-backend-preview.server");
const localTransport = transport.protectedReservationReadsBackend;
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...transport,
  protectedReservationReadsBackend: Effect.suspend(() =>
    rpcAccess
      ? Effect.succeed({ transport: "rpc" as const, preview: undefined })
      : localTransport
  ),
}));
const workspaceRpc = await import("@/shared/rpc/workspace-rpc-client.server");
const testRpc = {
  reservationAccessState: ({ orderId }: { readonly orderId: string }) =>
    Effect.sync(() => {
      rpcReads.push(orderId);
      if (!rpcAccess) throw new Error("Missing access RPC fixture");
      return rpcAccess;
    }),
};
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...workspaceRpc,
  withWorkspaceRpcClient: <A, E>(
    _caller: AnonymousCaller,
    _preview: WorkspacePreviewBinding | undefined,
    access: (client: typeof testRpc) => Effect.Effect<A, E>
  ) => access(testRpc),
}));

let orderKind: OrderKind | undefined = "reservation";
const orderKindReads: string[] = [];
mock.module("@/features/order/backend/order-kind", () => ({
  loadOrderKind: async (id: string) => {
    orderKindReads.push(id);
    return orderKind;
  },
}));

let passesEnabled = false;
let unlimitedAccess: UnlimitedAccessView | { state: "sign-in" | "not-found" } =
  {
    state: "not-found",
  };
const unlimitedReads: Array<{ id: string; cookie?: string }> = [];
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    isCoworkPassesPageOpenAfterConnection: async () => passesEnabled,
  })
);
mock.module("@/features/passes/backend/unlimited-access", () => ({
  loadUnlimitedAccessPage: async (
    id: string,
    _headers: Headers,
    cookie?: string
  ) => {
    unlimitedReads.push({ id, cookie });
    return unlimitedAccess;
  },
}));

let accessReadFails = false;
const accessReads: string[] = [];
const readAccessCookies: Array<{
  accessCookie?: string;
  invitationCookie?: string;
}> = [];
const accessService = {
  getAccess: ({
    orderId,
    accessCookie,
    invitationCookie,
  }: {
    readonly orderId: string;
    readonly accessCookie?: string;
    readonly invitationCookie?: string;
  }) =>
    Effect.suspend(() => {
      accessReads.push(orderId);
      readAccessCookies.push({ accessCookie, invitationCookie });
      return accessReadFails
        ? Effect.fail(new Error("synthetic access read failure"))
        : Effect.succeed({ state: "unavailable" });
    }),
};
class ReservationAccessService extends Context.Service<
  ReservationAccessService,
  typeof accessService
>()("@deskohub-workspace/reservation/ReservationAccessService") {
  static Live = Layer.succeed(this, accessService);
}
mock.module(
  "@/features/reservation/backend/reservation-access.service",
  () => ({
    ReservationAccessService,
  })
);

mock.module(
  "@/features/reservation/components/reservation-access-page",
  () => ({
    ReservationAccessPage: ({
      access,
      orderId,
    }: {
      readonly access: { readonly state: string };
      readonly orderId: string;
    }) => <section data-access={access.state} data-order={orderId} />,
  })
);

const { ReservationAccessRoute } = await import("./reservation-access-route");

const orderId = workspaceReservationIdSchema.make("reservation-access-route");
const passOrderId = orderIdSchema.make("01900000-0000-7000-8000-000000000014");

const renderRoute = async (order: string = orderId) => {
  const errors: unknown[] = [];
  const { prelude } = await prerender(
    await ReservationAccessRoute({
      params: Promise.resolve({ orderId: order }),
    }),
    {
      onError: (error) => {
        errors.push(error);
      },
    }
  );
  return { errors, html: await new Response(prelude).text() };
};

describe("ReservationAccessRoute", () => {
  afterEach(() => {
    orderKind = "reservation";
    orderKindReads.length = 0;
    rpcAccess = undefined;
    rpcReads.length = 0;
    accessReads.length = 0;
    accessReadFails = false;
    readAccessCookies.length = 0;
    requestCookies.clear();
    passesEnabled = false;
    unlimitedReads.length = 0;
    unlimitedAccess = { state: "not-found" };
  });

  test("serves the reservation access page for a reservation order", async () => {
    const { errors, html } = await renderRoute();

    expect(errors).toEqual([]);
    expect(orderKindReads).toEqual([orderId]);
    expect(accessReads).toEqual([orderId]);
    expect(html).toContain(`data-order="${orderId}"`);
  });

  test("renders a protected RPC result without reading the local order", async () => {
    rpcAccess = { state: "invalid_link" };

    const { errors, html } = await renderRoute();

    expect(errors).toEqual([]);
    expect(rpcReads).toEqual([orderId]);
    expect(orderKindReads).toEqual([]);
    expect(accessReads).toEqual([]);
    expect(html).toContain('data-access="invalid_link"');
  });

  test("answers a failed read as unavailable instead of an error page", async () => {
    accessReadFails = true;

    const { errors, html } = await renderRoute();

    expect(errors).toEqual([]);
    expect(html).toContain('data-access="unavailable"');
  });

  test("checks the pass release gate before fetching unlimited access over RPC", async () => {
    rpcAccess = { state: "pass-purchase" };

    const { errors } = await renderRoute(passOrderId);

    expect(errors).toEqual([expect.any(NotFoundSignal)]);
    expect(rpcReads).toEqual([passOrderId]);
    expect(orderKindReads).toEqual([]);
    expect(unlimitedReads).toEqual([]);
  });

  test("serves the reservation access page for an order id no order has", async () => {
    orderKind = undefined;

    const { errors, html } = await renderRoute();

    expect(errors).toEqual([]);
    expect(accessReads).toEqual([orderId]);
    expect(html).toContain('data-access="unavailable"');
  });

  test("passes both access cookies for this reservation to authorization", async () => {
    requestCookies.set(
      getUnlimitedAccessCookieName(passOrderId),
      "synthetic-pass-cookie"
    );
    requestCookies.set(
      getReservationAccessCookieName(orderId),
      "synthetic-owner-cookie"
    );
    requestCookies.set(
      getReservationInvitationCookieName(orderId),
      "synthetic-invitee-cookie"
    );
    const otherOrderId = workspaceReservationIdSchema.make("another-order");
    requestCookies.set(
      getReservationInvitationCookieName(otherOrderId),
      "unrelated-invitee-cookie"
    );
    const { errors } = await renderRoute();

    expect(errors).toEqual([]);
    expect(readAccessCookies).toEqual([
      {
        accessCookie: "synthetic-owner-cookie",
        invitationCookie: "synthetic-invitee-cookie",
      },
    ]);
  });

  test("answers a pass purchase order with not found while passes are disabled", async () => {
    orderKind = "pass-purchase";

    const { errors } = await renderRoute(passOrderId);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(NotFoundSignal);
    expect(accessReads).toEqual([]);
    expect(unlimitedReads).toEqual([]);
  });

  test("renders the Unlimited purchase access route without consulting ordinary reservation authorization", async () => {
    orderKind = "pass-purchase";
    passesEnabled = true;
    requestCookies.set(
      getUnlimitedAccessCookieName(passOrderId),
      "synthetic-pass-cookie"
    );
    requestCookies.set(
      getReservationAccessCookieName(passOrderId),
      "synthetic-reservation-cookie"
    );
    unlimitedAccess = {
      state: "available",
      tier: "reserved-desk",
      validFrom: plainDateStringSchema.make("2030-03-29"),
      validUntil: plainDateStringSchema.make("2030-04-28"),
      date: Temporal.PlainDate.from("2030-03-31"),
      day: 3,
      totalDays: 30,
      continuesTomorrow: true,
      endsAt: Temporal.Instant.from("2030-03-31T22:00Z"),
      deskLabel: "Desk 14",
      code: "246813579",
    };

    const { errors, html } = await renderRoute(passOrderId);

    expect(errors).toEqual([]);
    expect(unlimitedReads).toEqual([
      { id: passOrderId, cookie: "synthetic-pass-cookie" },
    ]);
    expect(accessReads).toEqual([]);
    expect(html).toContain("Today’s door code");
    expect(html).toContain("Day 3 of 30");
    expect(html).toContain("Desk 14");
    expect(html).toContain("until midnight");

    unlimitedAccess = {
      ...unlimitedAccess,
      day: 31,
      totalDays: 32,
      date: Temporal.PlainDate.from("2030-04-28"),
      validUntil: plainDateStringSchema.make("2030-04-30"),
      endsAt: Temporal.Instant.from("2030-04-28T22:00Z"),
    };
    const adjusted = await renderRoute(passOrderId);
    expect(adjusted.errors).toEqual([]);
    expect(adjusted.html).toContain("Day 31 of 32");
    expect(adjusted.html.match(/min-w-0 flex-1 rounded-full/g)).toHaveLength(
      32
    );
  });

  test("continues sign-in to the same pass access URL", async () => {
    orderKind = "pass-purchase";
    passesEnabled = true;
    unlimitedAccess = { state: "sign-in" };

    const { errors } = await renderRoute(passOrderId);

    expect(errors).toHaveLength(1);
    const [redirectError] = errors;
    if (!(redirectError instanceof RedirectSignal)) {
      throw new Error("Expected RedirectSignal");
    }
    const redirectPath = new URL(
      redirectError.message,
      "https://example.invalid"
    );
    expect(redirectPath.pathname).toEqual("/en-US/auth/sign-in");
    expect(redirectPath.searchParams.get("returnTo")).toEqual(
      `/en-US/reservation/access/${passOrderId}`
    );
    expect(accessReads).toEqual([]);
  });

  test("answers an invalid order id with not found before reading the order", async () => {
    const { errors } = await renderRoute("");

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(NotFoundSignal);
    expect(orderKindReads).toEqual([]);
    expect(accessReads).toEqual([]);
  });
});
