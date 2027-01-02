/**
 * What a link in one of our emails opens, as its address says it. It never
 * depends on whether the link, the booking or the person exists.
 */
export const emailLinkKinds = [
  "booking",
  "invitation",
  "invoice",
  "pass",
  "email-settings",
  "sign-in",
] as const;

export type EmailLinkKind = (typeof emailLinkKinds)[number];

export const isEmailLinkKind = (value: string): value is EmailLinkKind =>
  emailLinkKinds.some((kind) => kind === value);
