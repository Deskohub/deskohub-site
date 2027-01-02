import "server-only";

import type { DotyposCustomerId } from "@deskohub/dotypos";
import { Effect, Layer, Option, Schema } from "effect";
import { notFound } from "next/navigation";
import { cache } from "react";
import {
  AdministrationRecordNotFound,
  runAdministrationPage,
} from "@/features/administrators/server/administration-request.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { orderIdSchema } from "@/features/order";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { isAdminPassViewsOpen } from "./pass-admin-access.server";
import {
  listAdministrationHeldPassChanges,
  listAdministrationHeldPassChangesFromBackend,
  listAdministrationUnreleasedPasses,
  listAdministrationUnreleasedPassesFromBackend,
} from "./pass-change-transport.server";
import {
  listAdministrationPasses,
  listAdministrationPassesFromBackend,
  readAdministrationCustomerPasses,
  readAdministrationCustomerPassesFromBackend,
  readAdministrationPass,
  readAdministrationPassFromBackend,
  readAdministrationReservationPassLinks,
  readAdministrationReservationPassLinksFromBackend,
} from "./pass-reads-transport.server";
import {
  listAdministrationHeldPassWithdrawals,
  listAdministrationHeldPassWithdrawalsFromBackend,
} from "./pass-withdrawals-transport.server";

const requireAdminPassViews = async () => {
  if (!(await isAdminPassViewsOpen())) notFound();
};

export const loadAdminPasses = async () => {
  await requireAdminPassViews();
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.passes",
    listAdministrationPasses(locale, {}),
    Layer.empty,
    {
      locale,
      query: (client) => listAdministrationPassesFromBackend(client, {}),
    }
  );
};

type FoundPass = Effect.Success<ReturnType<typeof readAdministrationPass>>;

const requirePass = Effect.fnUntraced(function* (found: FoundPass) {
  if (Option.isNone(found)) return yield* new AdministrationRecordNotFound();
  const detail = found.value;
  return {
    ...detail,
    deskLabels: new Map(
      detail.deskLabels.map(({ tableId, label }) => [tableId, label])
    ),
  };
});

export const loadAdminPass = cache(async (id: string) => {
  await requireAdminPassViews();
  const passId = Option.getOrElse(
    Schema.decodeOption(orderIdSchema)(id),
    notFound
  );
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.pass",
    Effect.flatMap(readAdministrationPass(locale, passId), requirePass),
    Layer.empty,
    {
      locale,
      query: (client) =>
        Effect.flatMap(
          readAdministrationPassFromBackend(client, passId),
          requirePass
        ),
    }
  );
});

/** The pass changes held up now, whether or not the pass pages are open. */
export const loadHeldPassChanges = cache(async () => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.held-pass-changes",
    listAdministrationHeldPassChanges(locale),
    Layer.empty,
    { locale, query: listAdministrationHeldPassChangesFromBackend }
  );
});

/** The ended passes that still have bookings. Can wait for Dotypos. */
export const loadUnreleasedPasses = cache(async () => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.unreleased-passes",
    listAdministrationUnreleasedPasses(locale),
    Layer.empty,
    { locale, query: listAdministrationUnreleasedPassesFromBackend }
  );
});

/** The pass withdrawals held up now, whether or not the pass pages are open. */
export const loadHeldPassWithdrawals = cache(async () => {
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.held-pass-withdrawals",
    listAdministrationHeldPassWithdrawals(locale),
    Layer.empty,
    { locale, query: listAdministrationHeldPassWithdrawalsFromBackend }
  );
});

export const loadAdminCustomerPasses = async (
  customerId: DotyposCustomerId
) => {
  if (!(await isAdminPassViewsOpen())) return null;
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.customer-passes",
    readAdministrationCustomerPasses(locale, customerId),
    Layer.empty,
    {
      locale,
      query: (client) =>
        readAdministrationCustomerPassesFromBackend(client, customerId),
    }
  );
};

export const loadReservationPassLinks = async (
  ids: readonly WorkspaceReservationId[]
) => {
  if (ids.length === 0 || !(await isAdminPassViewsOpen())) return undefined;
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.reservation-pass-links",
    readAdministrationReservationPassLinks(locale, ids),
    Layer.empty,
    {
      locale,
      query: (client) =>
        readAdministrationReservationPassLinksFromBackend(client, ids),
    }
  );
};
