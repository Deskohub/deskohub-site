export const title = "Referral attribution, invitation claims and referral locks";

const referredBy = (customer, referrer) =>
  referrer === "none" ? `${customer} has no referrer` : `${customer} referred by ${referrer}`;

const booking = { cardAna: "Ana's card booking", otherAna: "Ana's other booking", freeBen: "Ben's free booking" };

const invitationLabel = ({ claim }) => {
  const redeemed = ["cardAna", "otherAna"].filter((order) => claim[order] === "redeemed");
  if (redeemed.length > 1) return "Ana's invitation used twice";
  if (redeemed.length === 1) return `Ana's invitation used on ${booking[redeemed[0]].replace("Ana's ", "her ")}`;
  const reserved = ["cardAna", "otherAna"].filter((order) => claim[order] === "reserved");
  if (reserved.length > 1) return "Ana's invitation reserved twice";
  if (reserved.length === 1) return "Ana's invitation reserved";
  return "Ana's invitation free";
};

const anaBookingsLabel = ({ pay }) => {
  const paid = ["cardAna", "otherAna"].filter((order) => pay[order] === "paid");
  if (paid.length === 2) return "Ana paid both bookings";
  if (paid.length === 1) return `Ana paid ${booking[paid[0]].replace("Ana's ", "her ")}`;
  return ["cardAna", "otherAna"].some((order) => pay[order] === "pending")
    ? "Ana's payment pending"
    : "Ana has no paid booking";
};

const anaCheckoutLabel = ({ pc, holder }) => {
  if (holder["acct:Ana"] === "section:cardAna") return "Ana's card checkout holds her account lock";
  if (pc.cardAna === "timedOut") return "Ana's card checkout timed out";
  return "Ana's card checkout holds no account lock";
};

const benLabel = ({ pay, pc, holder }) => {
  if (pay.freeBen === "paid") return "Ben's free booking paid";
  if (pc.freeBen === "timedOut") return "Ben's free booking failed on the lock timeout";
  if (pc.freeBen === "rejected") return "Ben's free booking refused";
  if (holder["acct:Ben"] === "section:freeBen") return "Ben's checkout holds his account lock";
  return "Ben's free booking not started";
};

export const state = (v) => ({
  Referrals: `${referredBy("Ana", v.referrer.Ana)}, ${referredBy("Ben", v.referrer.Ben)}`,
  Invitation: invitationLabel(v),
  "Ana's bookings": anaBookingsLabel(v),
  "Ana's card checkout": anaCheckoutLabel(v),
  "Ben's checkout": benLabel(v),
  "Referral graph": v.holder.graph === "none" ? "Unlocked" : `Locked by ${actor[v.holder.graph]}`,
});

export const group = (v) => (v.pay.cardAna === "paid" || v.pay.otherAna === "paid" || v.pay.freeBen === "paid" ? "paid" : "open");
export const colors = { paid: "teal", open: "blue" };

const actor = {
  acceptAna: "Ana's account",
  acceptBen: "Ben's account",
  cardAna: "Ana's card checkout",
  otherAna: "Ana's other checkout",
  freeBen: "Ben's free checkout",
};

const lockName = (lock) => {
  if (lock === "graph") return "the referral graph";
  const [kind, customer] = lock.split(":");
  return kind === "acct" ? `${customer}'s account` : `${customer}'s first-booking`;
};

const mover = (from, to) =>
  Object.keys(to.pc).find(
    (process) =>
      from.pc[process] !== to.pc[process] ||
      from.got[process] !== to.got[process] ||
      from.verdict[process] !== to.verdict[process],
  );

const commitLabel = (process, from, to) => {
  const who = actor[process];
  switch (from.pc[process]) {
    case "accept":
      return to.referrer !== from.referrer &&
        Object.keys(to.referrer).some((customer) => to.referrer[customer] !== from.referrer[customer])
        ? `${who} records the referral`
        : `${who} is refused the referral`;
    case "admit":
      return to.pc[process] === "held" ? `${who} admits the booking` : `${who} is refused admission`;
    case "expire":
      return `cleanup releases the hold of ${booking[process]}`;
    case "pay":
    case "recover":
    case "free":
      if (to.pay[process] !== "paid") {
        return from.pc[process] === "recover"
          ? "late-payment recovery refunds the payment"
          : `${who}'s payment is refused`;
      }
      return Object.keys(to.referrer).some((customer) => to.referrer[customer] !== from.referrer[customer])
        ? `${booking[process]} is paid and records the referral`
        : `${booking[process]} is paid`;
    default:
      return `${who} commits`;
  }
};

export function step(action, from, to) {
  switch (action) {
    case "ChooseCode": {
      const process = Object.keys(to.code).find((key) => from.code[key] !== to.code[key]);
      const customer = process === "acceptAna" ? "Ana" : "Ben";
      const owner = to.code[process];
      return `${customer}'s account submits ${owner === customer ? "their own" : `${owner}'s`} code`;
    }
    case "ChooseCheckout":
      return to.kind === "referral"
        ? "Ana starts another checkout with Ben's code"
        : "Ana starts an ordinary checkout";
    case "EnterSection":
      return `${actor[mover(from, to)]} takes the account lock`;
    case "GraphWaitTimesOut":
      return `${actor[mover(from, to)]} gives up waiting for the referral graph lock`;
    case "LatePayment":
      return "Nexi captures Ana's card after the hold was released";
    case "Settle": {
      const process = ["cardAna", "otherAna"].find((order) => from.pc[order] !== to.pc[order]);
      return to.pc[process] === "expire"
        ? `the hold deadline of ${booking[process]} passes`
        : `Ana pays ${booking[process].replace("Ana's ", "her ")} by card`;
    }
    case "Done":
      return "nothing left to do";
    default:
      break;
  }
  const process = mover(from, to);
  if (!process) return null;
  if (action === "TakeLock") {
    const lock = Object.keys(to.holder).find((key) => from.holder[key] !== to.holder[key]);
    return `${actor[process]} takes ${lockName(lock)} lock`;
  }
  if (action === "Check") return `${actor[process]} reads under its locks`;
  return commitLabel(process, from, to);
}
