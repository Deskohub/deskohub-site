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
  listAdministrationUnreleasedPasses,
} from "./pass-change-transport.server";
import {
  listAdministrationPasses,
  readAdministrationCustomerPasses,
  readAdministrationPass,
  readAdministrationReservationPassLinks,
} from "./pass-reads-transport.server";
import { listAdministrationHeldPassWithdrawals } from "./pass-withdrawals-transport.server";

const requireAdminPassViews = async () => {
  if (!(await isAdminPassViewsOpen())) notFound();
};

export const loadAdminPasses = async () => {
  await requireAdminPassViews();
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.passes",
    listAdministrationPasses(locale, {}),
    Layer.empty
  );
};

export const loadAdminPass = cache(async (id: string) => {
  await requireAdminPassViews();
  const passId = Option.getOrElse(
    Schema.decodeOption(orderIdSchema)(id),
    notFound
  );
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.pass",
    Effect.gen(function* () {
      const found = yield* readAdministrationPass(locale, passId);
      if (Option.isNone(found))
        return yield* new AdministrationRecordNotFound();
      const detail = found.value;
      return {
        ...detail,
        deskLabels: new Map(
          detail.deskLabels.map(({ tableId, label }) => [tableId, label])
        ),
      };
    }),
    Layer.empty
  );
});

/** The pass changes held up now, whether or not the pass pages are open. */
export const loadHeldPassChanges = cache(async () =>
  runAdministrationPage(
    "administration.held-pass-changes",
    listAdministrationHeldPassChanges(await getRequestLocale()),
    Layer.empty
  )
);

/** The ended passes that still have bookings. Can wait for Dotypos. */
export const loadUnreleasedPasses = cache(async () =>
  runAdministrationPage(
    "administration.unreleased-passes",
    listAdministrationUnreleasedPasses(await getRequestLocale()),
    Layer.empty
  )
);

/** The pass withdrawals held up now, whether or not the pass pages are open. */
export const loadHeldPassWithdrawals = cache(async () =>
  runAdministrationPage(
    "administration.held-pass-withdrawals",
    listAdministrationHeldPassWithdrawals(await getRequestLocale()),
    Layer.empty
  )
);

export const loadAdminCustomerPasses = async (customerId: DotyposCustomerId) =>
  (await isAdminPassViewsOpen())
    ? runAdministrationPage(
        "administration.customer-passes",
        readAdministrationCustomerPasses(await getRequestLocale(), customerId),
        Layer.empty
      )
    : null;

export const loadReservationPassLinks = async (
  ids: readonly WorkspaceReservationId[]
) =>
  ids.length > 0 && (await isAdminPassViewsOpen())
    ? runAdministrationPage(
        "administration.reservation-pass-links",
        readAdministrationReservationPassLinks(await getRequestLocale(), ids),
        Layer.empty
      )
    : undefined;
