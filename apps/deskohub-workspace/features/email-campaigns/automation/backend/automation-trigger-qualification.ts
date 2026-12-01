import "server-only";

export {
  isOfTriggerStay,
  isPaidAsTriggerRequires,
  loadPaidReservations,
  loadStayTiers,
  loadStayVisits,
  mayBeOfTriggerStay,
  readsTriggerVisit,
  type StayVisit,
  stayTierCondition,
  triggerPayment,
  triggerStay,
} from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-trigger-qualification";
