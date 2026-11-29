import { pendingPassChange } from "@deskohub/workspace-backend/features/passes/backend/pending-pass-change";
import { and, eq, exists, type SQLWrapper, sql } from "drizzle-orm";
import type { WorkspaceDatabaseClient } from "@/db/database.service";
import { passAdministrationChanges } from "@/db/schema";
import type { OrderId } from "@/features/order";
import type { PassChange } from "../admin/pass-change";

export { pendingPassChange } from "@deskohub/workspace-backend/features/passes/backend/pending-pass-change";

export const hasPendingPassChange = (
  db: WorkspaceDatabaseClient,
  passId: OrderId | SQLWrapper,
  kind?: PassChange["_tag"]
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
