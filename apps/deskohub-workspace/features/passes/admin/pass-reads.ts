import "server-only";

import type { AdminPassDetail as AdminPassDetailView } from "@deskohub/workspace-rpc";

export {
  listAdminPasses,
  type ReservationPassLink,
  readAdminCustomerPasses,
  readAdminPass,
  readReservationPassLinks,
} from "@deskohub/workspace-backend/features/passes/admin/pass-reads";

/** One pass as administration shows it, before its desks are named. */
export type AdminPassDetail = Omit<
  typeof AdminPassDetailView.Type,
  "deskLabels"
>;
