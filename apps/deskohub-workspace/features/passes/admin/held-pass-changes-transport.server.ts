import "server-only";

import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { listHeldPassChanges } from "@deskohub/workspace-backend/features/passes/admin/held-pass-changes";
import { Effect } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";

/** The oldest held-up pass changes, and how many there are. */
export const listAdministrationHeldPassChanges = (locale: SupportedLocale) =>
  withAdministrationTransport(
    locale,
    listHeldPassChanges().pipe(Effect.provide(WorkspaceDatabase.Default)),
    (client) => client.listAdministrationHeldPassChanges()
  );
