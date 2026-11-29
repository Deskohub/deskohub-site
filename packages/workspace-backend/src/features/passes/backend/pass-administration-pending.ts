import type { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { PassChange } from "@deskohub/workspace-domain/features/passes/admin/pass-change";
import { and, eq, exists, type SQLWrapper, sql } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { passAdministrationChanges } from "../../../db/schema";
import { pendingPassChange } from "./pending-pass-change";

export { pendingPassChange } from "./pending-pass-change";

export const hasPendingPassChange = (
  db: WorkspaceDatabaseClient,
  passId: OrderId | SQLWrapper,
  kind?: PassChange<typeof DotyposCustomerIdSchema>["_tag"]
) =>
  exists(
    db
      .select({ id: passAdministrationChanges.requestId })
      .from(passAdministrationChanges)
      .where(
        and(
          eq(passAdministrationChanges.passId, passId),
          pendingPassChange,
          kind === undefined
            ? undefined
            : sql`${passAdministrationChanges.change}->>'_tag' = ${kind}`
        )
      )
  );
