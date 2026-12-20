import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  reservationAccessTokenSchema,
  reservationInvitationTokenSchema,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect } from "effect";
import {
  getReservationStatusPath,
  resolveReservationStatusPath,
} from "../../checkout/backend/checkout/reservation-status-url";
import {
  getReservationInvitationPath,
  resolveReservationInvitationPath,
} from "./protected-reservation-path";
import {
  getReservationAccessPath,
  getReservationInvoicePath,
  resolveReservationAccessPath,
  resolveReservationInvoicePath,
} from "./reservation-access-url";

const accessToken = reservationAccessTokenSchema.make("signed-access-token");
const invitationToken = reservationInvitationTokenSchema.make(
  "signed-invitation-token"
);
const orderId = workspaceReservationIdSchema.make("reservation-id");

const runInConfig = <A>(
  effect: Effect.Effect<A>,
  environment: Readonly<Record<string, string>>
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
      )
    )
  );

describe("reservation access URL", () => {
  // The synchronous path builders read the deployment stage from the process environment.
  const previousVercelEnv = process.env.VERCEL_ENV;
  beforeAll(() => {
    process.env.VERCEL_ENV = "development";
  });
  afterAll(() => {
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnv;
  });

  test("builds the localized protected access path", () => {
    expect(
      getReservationAccessPath({
        locale: "en-US",
        orderId,
        accessToken,
      })
    ).toBe(
      "/en-US/reservation/access/reservation-id?accessToken=signed-access-token"
    );
  });

  test("builds the invoice path with the same capability", () => {
    expect(
      getReservationInvoicePath({
        locale: "en-US",
        orderId,
        accessToken,
      })
    ).toBe(
      "/en-US/reservation/invoice/reservation-id?accessToken=signed-access-token"
    );
  });

  test("keeps synchronous invitation and status path builders working", () => {
    expect(
      getReservationInvitationPath({
        locale: "en-US",
        orderId,
        invitationToken,
      })
    ).toBe(
      "/en-US/reservation/access/reservation-id?invitationToken=signed-invitation-token"
    );
    expect(
      getReservationStatusPath({
        locale: "en-US",
        orderId,
      })
    ).toBe("/en-US/reservation/status/reservation-id");
  });

  test("resolves access, invoice, invitation, and status paths from each scoped ConfigProvider without cross-scope leaks", async () => {
    const previewWithBypass = {
      VERCEL_ENV: "preview",
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-scope-a-bypass",
    };
    const previewWithoutBypass = {
      VERCEL_ENV: "preview",
    };
    const productionWithBypass = {
      VERCEL_ENV: "production",
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-prod-ignored",
    };

    const accessEffect = resolveReservationAccessPath({
      locale: "en-US",
      orderId,
      accessToken,
      setBypassCookie: true,
    });
    const invoiceEffect = resolveReservationInvoicePath({
      locale: "en-US",
      orderId,
      accessToken,
      setBypassCookie: true,
    });
    const invitationEffect = resolveReservationInvitationPath({
      locale: "en-US",
      orderId,
      invitationToken,
      setBypassCookie: true,
    });
    const statusEffect = resolveReservationStatusPath({
      locale: "en-US",
      orderId,
      setBypassCookie: true,
    });

    const bypassSuffix =
      "x-vercel-protection-bypass=synthetic-scope-a-bypass&x-vercel-set-bypass-cookie=true";

    expect(await runInConfig(accessEffect, previewWithBypass)).toBe(
      `/en-US/reservation/access/reservation-id?accessToken=signed-access-token&${bypassSuffix}`
    );
    expect(await runInConfig(accessEffect, previewWithoutBypass)).toBe(
      "/en-US/reservation/access/reservation-id?accessToken=signed-access-token"
    );
    expect(await runInConfig(accessEffect, productionWithBypass)).toBe(
      "/en-US/reservation/access/reservation-id?accessToken=signed-access-token"
    );

    expect(await runInConfig(invoiceEffect, previewWithBypass)).toBe(
      `/en-US/reservation/invoice/reservation-id?accessToken=signed-access-token&${bypassSuffix}`
    );
    expect(await runInConfig(invoiceEffect, previewWithoutBypass)).toBe(
      "/en-US/reservation/invoice/reservation-id?accessToken=signed-access-token"
    );

    expect(await runInConfig(invitationEffect, previewWithBypass)).toBe(
      `/en-US/reservation/access/reservation-id?invitationToken=signed-invitation-token&${bypassSuffix}`
    );
    expect(await runInConfig(invitationEffect, previewWithoutBypass)).toBe(
      "/en-US/reservation/access/reservation-id?invitationToken=signed-invitation-token"
    );

    expect(await runInConfig(statusEffect, previewWithBypass)).toBe(
      `/en-US/reservation/status/reservation-id?${bypassSuffix}`
    );
    expect(await runInConfig(statusEffect, previewWithoutBypass)).toBe(
      "/en-US/reservation/status/reservation-id"
    );
    expect(await runInConfig(statusEffect, productionWithBypass)).toBe(
      "/en-US/reservation/status/reservation-id"
    );
  });
});
