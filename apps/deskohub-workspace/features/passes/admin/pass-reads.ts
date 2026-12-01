import "server-only";

export {
  type AdminPassDetail,
  listAdminPasses,
  type ReservationPassLink,
  readAdminCustomerPasses,
  readAdminPass,
  readReservationPassLinks,
} from "@deskohub/workspace-backend/features/passes/admin/pass-reads";
