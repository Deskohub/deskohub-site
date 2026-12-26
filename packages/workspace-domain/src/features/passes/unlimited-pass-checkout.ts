import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Option, Schema } from "effect";
import {
  type PlainDate,
  plainDateStringSchema,
} from "../../shared/utils/temporal";
import {
  type WorkspaceProductMonitorOption,
  workspaceProductMonitorOptions,
} from "../checkout/product-catalog";
import type { OrderId } from "../order/order";
import { type PassTier, passTiers } from "./pass-offer";
import { unlimitedPassCheckoutPath } from "./routes";
import type { UnlimitedPassSelection } from "./unlimited-pass";

export type UnlimitedPassOptions =
  | Omit<Extract<UnlimitedPassSelection, { tier: "open-space" }>, "startDate">
  | Omit<
      Extract<UnlimitedPassSelection, { tier: "reserved-desk" }>,
      "startDate"
    >
  | Omit<
      Extract<UnlimitedPassSelection, { tier: "reserved-desk-workstation" }>,
      "startDate"
    >;

export type UnlimitedPassStartDates = {
  readonly "open-space": readonly PlainDate[];
  readonly "reserved-desk": readonly PlainDate[];
  readonly "reserved-desk-workstation": Readonly<
    Record<WorkspaceProductMonitorOption, readonly PlainDate[]>
  >;
};

const decodeStartDate = Schema.decodeUnknownOption(plainDateStringSchema);

export function unlimitedPassOptionsForTier(
  tier: PassTier
): UnlimitedPassOptions {
  switch (tier) {
    case "open-space":
      return { tier, coffee: false };
    case "reserved-desk":
      return { tier };
    case "reserved-desk-workstation":
      return { tier, monitorOption: workspaceProductMonitorOptions[0] };
  }
}

export function readUnlimitedPassSelection(query: {
  readonly tier?: string | string[];
  readonly startDate?: string | string[];
  readonly coffee?: string | string[];
  readonly monitorOption?: string | string[];
}): { readonly options: UnlimitedPassOptions; readonly startDate?: PlainDate } {
  const options = unlimitedPassOptionsForTier(
    passTiers.find((tier) => tier === query.tier) ?? "reserved-desk"
  );
  const startDate = Option.getOrUndefined(decodeStartDate(query.startDate));
  if (options.tier === "open-space") {
    return {
      options: { ...options, coffee: query.coffee === "true" },
      startDate,
    };
  }
  if (options.tier === "reserved-desk-workstation") {
    return {
      options: {
        ...options,
        monitorOption:
          workspaceProductMonitorOptions.find(
            (option) => option === query.monitorOption
          ) ?? options.monitorOption,
      },
      startDate,
    };
  }
  return { options, startDate };
}

export type UnlimitedPassOrderLink =
  | { readonly kind: "resume"; readonly orderId: OrderId }
  | { readonly kind: "replace"; readonly orderId: OrderId }
  | {
      readonly kind: "edit";
      readonly predecessorOrderIds: readonly OrderId[];
      readonly supersedeOrderId?: OrderId;
      readonly legacyPredecessorOrderIds?: readonly OrderId[];
    }
  | {
      readonly kind: "submitted";
      readonly orderId: OrderId;
      readonly predecessorOrderIds: readonly OrderId[];
      readonly supersedeOrderId?: OrderId;
      readonly legacyPredecessorOrderIds?: readonly OrderId[];
    };

export const unlimitedCheckoutPredecessorLimit = 8;

export type UnlimitedCheckoutHandoff = {
  readonly token: string;
  readonly orderId: OrderId;
  readonly predecessorOrderIds: readonly OrderId[];
};

export function getUnlimitedCheckoutPredecessors(
  order?: UnlimitedPassOrderLink
) {
  if (!order) return [];
  switch (order.kind) {
    case "edit":
      return order.predecessorOrderIds;
    case "submitted":
      return [order.orderId, ...order.predecessorOrderIds];
    case "replace":
    case "resume":
      return [order.orderId];
  }
}

/** The order a link itself names as the one the buyer last continued with. */
export function getUnlimitedLinkOrderId(order?: UnlimitedPassOrderLink) {
  return order?.kind === "edit" ? order.supersedeOrderId : order?.orderId;
}

/**
 * `discountCodeOrderId` is the order whose code the next one takes over. The
 * link names it only when the order it carries is a different one.
 */
export function getUnlimitedPassChoosePath(
  locale: Locale,
  options: UnlimitedPassOptions,
  startDate?: PlainDate,
  order?: UnlimitedPassOrderLink,
  renewsPassId?: OrderId,
  autoRenew?: boolean,
  discountCodeOrderId?: OrderId
) {
  const query = new URLSearchParams({
    tier: options.tier,
    ...(renewsPassId && { renew: renewsPassId }),
    ...(autoRenew && { autoRenew: "true" }),
    ...(startDate !== undefined && { startDate }),
    ...(order?.kind === "resume" && { order: order.orderId }),
    ...(order?.kind === "replace" && { supersedeOrder: order.orderId }),
    ...(order?.kind === "submitted" && { submittedOrder: order.orderId }),
    ...(options.tier === "open-space" && options.coffee && { coffee: "true" }),
    ...(options.tier === "reserved-desk-workstation" && {
      monitorOption: options.monitorOption,
    }),
    ...(discountCodeOrderId &&
      discountCodeOrderId !== getUnlimitedLinkOrderId(order) && {
        codeOrder: discountCodeOrderId,
      }),
  });
  if (order?.kind === "submitted" || order?.kind === "edit") {
    if (order.supersedeOrderId) {
      query.set("supersedeOrder", order.supersedeOrderId);
    }
    if (
      order.predecessorOrderIds.length > 0 &&
      !order.supersedeOrderId &&
      !order.legacyPredecessorOrderIds?.length
    ) {
      query.set("predecessorMode", "history");
    }
    for (const orderId of order.predecessorOrderIds) {
      query.append("predecessorOrder", orderId);
    }
    for (const orderId of order.legacyPredecessorOrderIds ?? []) {
      query.append("legacyPredecessorOrder", orderId);
    }
  }
  return `/${locale}${unlimitedPassCheckoutPath}?${query}`;
}

export function getUnlimitedPassDetailsPath(
  locale: Locale,
  selection: UnlimitedPassSelection,
  order?: UnlimitedPassOrderLink,
  renewsPassId?: OrderId,
  autoRenew?: boolean,
  discountCodeOrderId?: OrderId
) {
  const path = getUnlimitedPassChoosePath(
    locale,
    selection,
    selection.startDate,
    order,
    renewsPassId,
    autoRenew,
    discountCodeOrderId
  );
  return `${path}&step=details`;
}

export function getUnlimitedPassPayPath(locale: Locale, orderId: OrderId) {
  const query = new URLSearchParams({ order: orderId, step: "pay" });
  return `/${locale}${unlimitedPassCheckoutPath}?${query}`;
}

export function availableUnlimitedPassStarts(
  starts: UnlimitedPassStartDates,
  options: UnlimitedPassOptions
) {
  return options.tier === "reserved-desk-workstation"
    ? starts[options.tier][options.monitorOption]
    : starts[options.tier];
}

export type UnlimitedPassAvailabilityData = {
  readonly status: "ready";
  readonly today: PlainDate;
  readonly lastStartDate: PlainDate;
  readonly starts: UnlimitedPassStartDates;
};
