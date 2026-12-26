export const title = "QR settlement and entry-pack purchase";

const values = (record) => Object.values(record);

const qrLabel = (v) => {
  const rows = values(v.qRow);
  if (rows.includes("discrepancy")) return "Credit not settled, no exit";
  if (values(v.qRec).includes("pending")) {
    return values(v.qTask).some(Boolean) ? "Late payment in recovery" : "Late payment recorded, recovery not queued";
  }
  const refund = rows.includes("refund") ? ", a credit marked for refund" : "";
  if (v.qKept.includes("card")) return `Card payment kept${refund}`;
  if (v.qKept.length > 0) {
    return v.qFulfil ? `QR credit kept${refund}` : `QR credit kept, fulfillment not queued${refund}`;
  }
  if (rows.some((row) => row === "review" || row === "endedReview")) {
    return `Late payment needs a staff review${refund}`;
  }
  if (v.qPay === "pending") return "Waiting for payment";
  return `Window ended unpaid${refund}`;
};

const packLabel = (v) => {
  const refund = values(v.pRefund).includes("required") ? ", a payment marked for refund" : "";
  if (v.pOrder === "pending") {
    return v.pActive === "A" ? "First card payment open" : "Retried card payment open";
  }
  if (v.pOrder === "ended") return `Payment ended unpaid${refund}`;
  if (v.pFulfil === "not_started") return `Paid, confirmation not recorded${refund}`;
  if (v.pFulfil === "awaiting") return `Paid, invoice delivery pending${refund}`;
  return `Pass delivered${refund}`;
};

export const state = (v) =>
  v.kind === "qr" ? ["QR reservation", qrLabel(v)] : ["Entry pack", packLabel(v)];

export const group = (v) => {
  const label = v.kind === "qr" ? qrLabel(v) : packLabel(v);
  if (label.includes("no exit") || label.includes("not queued")) return "attention";
  if (/kept|delivered/.test(label)) return "settled";
  if (/unpaid/.test(label)) return "ended";
  return "open";
};

export const colors = {
  open: "blue",
  settled: "teal",
  ended: "tan",
  attention: "pink",
};

const changed = (from, to, key) =>
  Object.keys(to[key]).find((id) => JSON.stringify(from[key][id]) !== JSON.stringify(to[key][id]));

export function step(action, from, to) {
  switch (action) {
    case "CustomerTransfers":
      return to.qBank[changed(from, to, "qBank")] === "exact"
        ? "the customer transfers the exact amount"
        : "the customer transfers another amount";
    case "CardCaptured": {
      const row = to.qRow.card;
      if (row === "winner") return "the card payment settles in the window";
      if (row === "recovery") return "a late card payment starts recovery";
      return "the card payment is marked for refund";
    }
    case "WindowCloses":
      return "the 30-minute payment window ends";
    case "LaterQrActivity":
      return "another QR checkout wakes polling";
    case "PollIngests": {
      const credit = changed(from, to, "qRow") ?? changed(from, to, "qDecided");
      const row = credit && to.qRow[credit];
      const lost = to.qRetry && !from.qRetry ? ", and the queue step fails" : "";
      if (row === "discrepancy") return `polling records a credit it cannot settle${lost}`;
      if (row === "winner") return `polling settles the credit as the payment${lost}`;
      if (row === "recovery") return `polling starts late-payment recovery${lost}`;
      return `polling marks the credit for refund${lost}`;
    }
    case "PollRedelivers":
      return "the failed poll is redelivered and queues its work";
    case "DailyBackstop":
      return "the daily backstop queues fulfillment";
    case "RecoveryRuns":
      return values(to.qRec).includes("recovered") && !values(from.qRec).includes("recovered")
        ? "recovery books the reservation again"
        : values(to.qRec).includes("review") && !values(from.qRec).includes("review")
          ? "recovery stops for a staff review"
          : "recovery marks the payment for refund";
    case "StaffCancels":
      return "staff cancel the reservation, and the payment is marked for refund";
    case "CustomerPays":
      return "the customer pays on a card page";
    case "NexiRefuses":
      return "Nexi refuses the card";
    case "CutoffPasses":
      return "the 30-minute provider cutoff passes";
    case "SweepSeesNoActivity":
      return "the sweep sees no Nexi activity";
    case "SweepExpires":
      return "the sweep ends the attempt";
    case "CustomerRetries":
      return "the buyer tries payment again";
    case "NotificationArrives":
      return "a Nexi notification arrives";
    case "NotificationApplied":
      if (to.pOrder === "paid" && from.pOrder !== "paid") return "the payment activates the pass";
      if (to.pOrder === "ended" && from.pOrder !== "ended") return "the card failure ends the payment";
      if (values(to.pRefund).filter((r) => r === "required").length > values(from.pRefund).filter((r) => r === "required").length) {
        return "the late payment is marked for refund";
      }
      return "Workspace handles a notification";
    case "NotificationUnanswered":
      return "Nexi doesn't answer the check of a notification";
    case "SweepChecksHeld":
      if (to.pOrder === "paid" && from.pOrder !== "paid") return "the sweep finds the payment and activates the pass";
      return "the sweep asks Nexi about the unsettled notification";
    case "FulfilSends":
      return "fulfillment sends the confirmation";
    case "FulfilCrashes":
      return "the fulfillment run dies";
    case "FulfilRecordsSent":
      return "fulfillment records the confirmation";
    case "InlineRunInvoices":
    case "SweepInvoices":
      return "the invoice is delivered";
    case "Done":
      return "nothing left to do";
    default:
      return action;
  }
}
