export const title = "Customer account sign-in, signup code and deletion";

const accountLabel = ({ user, tomb, link }) => {
  if (user === "gone") return "Account deleted";
  if (user === "marked") return tomb ? "Tombstoned, login kept" : "Deletion requested";
  return link === "none" ? "Signed in, not linked" : "Linked to a Dotypos customer";
};

const ownProfiles = ({ linkedEver, revived, dotypos }) => [
  ...new Set([...linkedEver, ...revived, ...(dotypos.C2 === "absent" ? [] : ["C2"])]),
];

const profileLabel = (v) => {
  const { link, dotypos } = v;
  if (link !== "none") {
    return dotypos[link] === "active" ? "Profile linked" : "Linked profile expired";
  }
  const own = ownProfiles(v);
  if (own.some((customer) => dotypos[customer] === "active")) {
    return "Own profile active, not linked";
  }
  if (own.some((customer) => dotypos[customer] === "expired")) return "Own profile expired";
  return "No own profile";
};

const codeLabel = ({ intent, attributed }) => {
  if (intent === "open") return "Signup code waiting";
  if (intent === "applied") return "Signup code applied";
  if (intent === "notApplied") return "Signup code refused";
  return attributed ? "Referral recorded" : "No signup code";
};

const referralLabel = (v) => (v.codeLive ? codeLabel(v) : `${codeLabel(v)}, code lapsed`);

export const state = (v) => ({
  Account: accountLabel(v),
  Profile: profileLabel(v),
  Referral: referralLabel(v),
});

export const group = ({ user }) => (user === "live" ? "signup" : user === "marked" ? "deleting" : "deleted");

export const colors = { signup: "blue", deleting: "orange", deleted: "purple" };

const flow = (from, to) =>
  Object.keys(to.pc).find((name) => from.pc[name] !== to.pc[name]);

const who = (name) =>
  ({ signIn: "sign-in", complete: "profile completion", tab: "another tab" })[name] ?? name;

export function step(action, from, to) {
  switch (action) {
    case "SignInEnters":
      return "the customer opens the account page";
    case "SignInFindsLink":
      return to.pc.signIn === "done" ? "sign-in finds the account linked" : "sign-in finds no link";
    case "SignInClassifies":
      return to.pc.signIn === "claim"
        ? "sign-in finds one exact-email profile"
        : "sign-in finds no single profile";
    case "SignInClaims":
      return to.pc.signIn === "accept"
        ? "sign-in links the profile and reports it auto-linked"
        : "sign-in finds the account tombstoned";
    case "SignInClaimFails":
      return "sign-in's link write fails";
    case "CodeLapses":
      return "the referral code stops resolving";
    case "CompleteEnters":
      return to.pc.complete === "done"
        ? "completion is refused before it starts"
        : "the customer submits profile completion";
    case "CompleteResolves":
      if (to.pc.complete === "claim") return "completion finds one exact-email profile";
      if (to.pc.complete === "create") return "completion finds no profile";
      return "completion stops before creating";
    case "CompleteCreates":
      return to.pc.complete === "failed"
        ? "Dotypos creates the profile, but its response is lost"
        : "Dotypos creates the profile";
    case "CompleteClaims":
      return "completion links the profile and stores the signup code";
    case "CompleteClaimFails":
      return "the link write fails";
    case "CompleteRetries":
      return "the customer submits completion again";
    case "CompleteSkipsSettle":
      return "completion finds no code to settle";
    case "SettleLoads":
      return `${who(flow(from, to))} retries the signup code`;
    case "AcceptTakesGraph":
      return `${who(flow(from, to))} takes the referral lock`;
    case "AcceptDecides":
      return !from.attributed && to.attributed
        ? `${who(flow(from, to))} records the referral`
        : `${who(flow(from, to))} checks the referral again`;
    case "Settles":
      return `${who(flow(from, to))} stores the code's outcome`;
    case "DeleteEnters":
      return "the customer confirms account deletion";
    case "DeleteMarks":
      return "deletion marks the account";
    case "DeleteExpires":
      return from.link === "none"
        ? "deletion finds no linked profile to expire"
        : "deletion expires the linked profile";
    case "DeleteProviderFails":
      return "a provider step fails, so deletion stays retryable";
    case "DeleteTombstones":
      return "deletion leaves the tombstone";
    case "DeleteRemovesIdentity":
      return "Better Auth removes the login";
    case "DeleteCrashes":
      return "the deletion process dies";
    case "DeleteRetries":
      return "the customer retries deletion";
    case "CheckoutEnters":
      return "a signed-in checkout takes the account lock";
    case "CheckoutPays":
      return "the checkout payment commits";
    case "CheckoutLockTimesOut":
      return "the payment's referral lock wait times out";
    case "Done":
      return "nothing left to do";
    default:
      return action;
  }
}
