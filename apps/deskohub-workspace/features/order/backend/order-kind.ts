import { findOrderKind } from "@deskohub/workspace-backend/features/order/backend/order-kind";
import { Effect } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";

export { findOrderKind } from "@deskohub/workspace-backend/features/order/backend/order-kind";

/**
 * Reads the kind of the order a status or access URL names, so the route can
 * serve that kind's page.
 */
export const loadOrderKind = (orderId: string) =>
  findOrderKind(orderId).pipe(
    Effect.provide(WorkspaceDatabase.Default),
    runWorkspaceEffect("order.kind.load")
  );
