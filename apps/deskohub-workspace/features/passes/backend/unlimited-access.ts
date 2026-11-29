import { loadUnlimitedAccess as readUnlimitedAccess } from "@deskohub/workspace-backend/features/passes/backend/unlimited-access";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import type { OrderId } from "@/features/order";
import { ReservationAccessService } from "@/features/reservation-access";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";

export const loadUnlimitedAccess = (orderId: OrderId, accessCookie?: string) =>
  Effect.flatMap(CurrentCustomerAccount, ({ requireActive }) =>
    readUnlimitedAccess(orderId, accessCookie, requireActive)
  );

export const loadUnlimitedAccessPage = (
  orderId: OrderId,
  requestHeaders: Headers,
  accessCookie: string | undefined
) =>
  loadUnlimitedAccess(orderId, accessCookie).pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceDatabase.Default,
        CurrentCustomerAccount.Live,
        ReservationAccessService.Live,
        WorkspaceDotyposLayer
      )
    ),
    withWorkspaceRequestContext(requestHeaders),
    runWorkspaceEffect("passes.unlimitedAccess.load")
  );
