export const title = "Checkout payment, hold and late-payment recovery";

const holdLabel = ({ booking, cause, due }) => {
  if (booking === "held") return due ? "Hold past its deadline" : "Hold kept";
  if (booking === "released") return "Hold released";
  if (booking === "releaseFailed") return "Dotypos kept the hold, left for an operator";
  if (booking === "confirmed") return "Booking confirmed";
  return cause === "forced" ? "Force-cancelled by an operator" : "Cancelled by an operator";
};

const paymentLabel = ({
  payState,
  active,
  recovery,
  task,
  windowOpen,
  fulfillment,
}) => {
  if (Object.values(recovery).includes("processing")) return "Late payment recovery running";
  const recovering = Object.keys(recovery).filter((attempt) => recovery[attempt] === "pending");
  if (recovering.length > 0) {
    return recovering.some((attempt) => task[attempt] === "queued")
      ? "Late payment recovery queued"
      : "Late payment recovery not queued";
  }
  if (payState === "paid") {
    if (fulfillment === "done") return "Paid and fulfilled";
    return fulfillment === "queued"
      ? "Paid, fulfillment queued"
      : "Paid, fulfillment not queued";
  }
  if (payState === "pending") {
    if (active === "B") return "Retried card payment open";
    return windowOpen ? "Payment window open" : "Payment window ended";
  }
  if (payState === "cancelled") return "Payment cancelled";
  return "Payment ended unpaid";
};

export const state = (v) => ({ Reservation: holdLabel(v), Payment: paymentLabel(v) });

const page = (attempt) => (attempt === "A" ? "first card page" : "retried card page");
const changed = (from, to, key) =>
  Object.keys(to[key]).find((attempt) => from[key][attempt] !== to[key][attempt]);

export function step(action, from, to) {
  switch (action) {
    case "CustomerAuthorizes":
      return `the customer pays on the ${page(changed(from, to, "nexi"))}`;
    case "NexiCaptures":
      return "Nexi captures the payment";
    case "NexiFails":
      return "Nexi reports the card failed";
    case "CustomerRetries":
      return "the customer tries payment again";
    case "WindowCloses":
      return "the 30-minute payment window ends";
    case "HoldDeadlinePasses":
      return "the hold deadline passes";
    case "TaskNameLapses":
      return "the queue forgets the finished task";
    case "RunFulfillment":
      return "a fulfillment run confirms the booking to the customer";
    case "RecoveryRunFails":
      return "a recovery run fails and its task is acknowledged";
    case "Done":
      return "nothing left to do";
    case "OperatorCancels": {
      const cancel = to.cause === "forced"
        ? "an operator force-cancels the pending payment"
        : from.booking === "releaseFailed"
          ? to.cause === "operator"
            ? "an operator cancels the hold Dotypos kept"
            : "an operator cancels the hold Dotypos kept, but the release's cause stays recorded"
          : "an operator cancels the reservation";
      return changed(from, to, "recovery") ? `${cancel} and marks the pending recovery for refund` : cancel;
    }
    case "ClaimRecovery":
      return "a recovery run claims the late payment";
    case "FinishRecovery":
      return Object.values(to.recovery).includes("recovered")
        && !Object.values(from.recovery).includes("recovered")
        ? "recovery books the reservation again and keeps the payment"
        : "recovery refunds the payment";
    default:
      break;
  }
  const attempt = changed(from, to, "seen") ?? changed(from, to, "recovery");
  const outcome = attempt && to.seen[attempt];
  if (action === "HoldCleanup") {
    if (Object.values(to.att).includes("unfinished")) {
      return to.booking === "released"
        ? "cleanup gives up on the unfinished bank step and releases the hold"
        : "cleanup gives up on the unfinished bank step, but Dotypos keeps the hold";
    }
    if (to.booking === "released") return "cleanup releases the hold";
    if (to.booking === "releaseFailed") return "cleanup tries to release the hold, but Dotypos keeps it";
    if (!attempt) return "cleanup queues the recovery again";
  }
  if (to.payState === "paid" && to.fulfillment === "none") {
    return "the payment is saved, but its fulfillment message is lost";
  }
  if (outcome === "recovery" && to.task[attempt] === "none") {
    return "recovery is recorded, but its message is lost";
  }
  if (outcome === "kept") return "the payment confirms the booking";
  if (outcome === "recovery") return "the late payment starts recovery";
  if (outcome === "refund") return "the payment is marked for refund";
  if (outcome === "refused") return "Workspace refuses the payment, and every redelivery is refused too";
  return "recovery is recorded, but its message is lost";
}
