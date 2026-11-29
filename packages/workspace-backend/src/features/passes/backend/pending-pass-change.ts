import { and, isNull } from "drizzle-orm";
import { passAdministrationChanges } from "../../../db/schema";

export const pendingPassChange = and(
  isNull(passAdministrationChanges.completedAt),
  isNull(passAdministrationChanges.failedAt)
);
