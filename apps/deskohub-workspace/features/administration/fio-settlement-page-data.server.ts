import "server-only";

import { Layer, Option, Schema } from "effect";
import { cache } from "react";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";
import { getRequestLocale } from "@/features/i18n/server/request-locale";
import { orderIdSchema } from "@/features/order/order";
import {
  type FioStaffQueue,
  listFioOrderMovements,
  listFioOrderMovementsFromBackend,
  listFioSettlementQueue,
  listFioSettlementQueueFromBackend,
} from "./fio-settlement-transport.server";

export type { FioStaffQueue };

const decodeOrderId = Schema.decodeUnknownOption(orderIdSchema);

export const loadAdministrationFioMovements = cache(async (id: string) => {
  const orderId = decodeOrderId(id);
  if (Option.isNone(orderId)) return [];
  const locale = await getRequestLocale();
  return runAdministrationPage(
    "administration.fio-order-movements",
    listFioOrderMovements(locale, orderId.value),
    Layer.empty,
    {
      locale,
      query: (client) =>
        listFioOrderMovementsFromBackend(client, orderId.value),
    }
  );
});

const decodeCursor = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isUUID())
);

export const loadAdministrationFioQueue = async (
  kind: FioStaffQueue,
  cursor: string | undefined
) => {
  const beforeId = Option.getOrUndefined(decodeCursor(cursor));
  const locale = await getRequestLocale();
  const input = { kind, ...(beforeId && { beforeId }) };
  const movements = await runAdministrationPage(
    "administration.fio-settlement-queue",
    listFioSettlementQueue(locale, input),
    Layer.empty,
    {
      locale,
      query: (client) => listFioSettlementQueueFromBackend(client, input),
    }
  );
  return {
    movements,
    beforeId,
    nextCursor: movements.length === 100 ? movements.at(-1)?.id : undefined,
  };
};
