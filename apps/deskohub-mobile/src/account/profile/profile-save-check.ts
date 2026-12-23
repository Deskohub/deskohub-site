import { parsePhoneNumber } from "@deskohub/phone-number";
import type {
  CustomerProfile,
  CustomerProfileSave,
} from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import {
  billingFieldsOf,
  identityFields,
  type ProfileDraft,
  profileDraftOf,
  profileInputOf,
} from "./profile-draft";

const billingFields = ["billingKind", ...billingFieldsOf("business")] as const;
const comparedFields = [...identityFields, ...billingFields] as const;

/** A stored profile, a save of one, or what a draft would send. */
type ProfileDetails =
  | CustomerProfile
  | CustomerProfileSave
  | ReturnType<typeof profileInputOf>;

// What the Workspace stores for a field: trimmed text, and nothing for a
// blank or left out one. Personal billing isn't stored as a choice: without
// any billing text it is no billing at all.
const storedValue = (
  profile: ProfileDetails,
  field: (typeof comparedFields)[number]
) => {
  const values: Partial<Record<typeof field, unknown>> = {
    ...profile.billing,
    billingKind: profile.billing?.kind === "business" ? "business" : "",
    firstName: profile.firstName,
    lastName: profile.lastName,
    phone: profile.phone,
  };
  const value = values[field];
  return typeof value === "string" ? value.trim() : "";
};

// An entered phone is stored as its phone number, so two texts holding the
// same number are the same phone. Text without one compares as entered.
const samePhone = (left: string, right: string, phoneRegion: string) =>
  left === right ||
  Option.exists(parsePhoneNumber(left, phoneRegion), (phone) =>
    Option.contains(parsePhoneNumber(right, phoneRegion), phone)
  );

const differingFields = (
  left: ProfileDetails,
  right: ProfileDetails,
  phoneRegion: string
) =>
  comparedFields.filter((field) => {
    const a = storedValue(left, field);
    const b = storedValue(right, field);
    return field === "phone" ? !samePhone(a, b, phoneRegion) : a !== b;
  });

/**
 * Whether two profiles are the same once stored, their phones read in the
 * phone region.
 */
export const sameProfile = (
  left: ProfileDetails,
  right: ProfileDetails,
  phoneRegion: string
) => differingFields(left, right, phoneRegion).length === 0;

/** Whether saving the draft would leave the profile as it is. */
export const holdsDraft = (
  profile: CustomerProfile,
  draft: ProfileDraft,
  phoneRegion: string
) => sameProfile(profileInputOf(draft), profile, phoneRegion);

/**
 * Whether the profile read after a save holds everything the save changed.
 * Fields the customer left alone don't count: another device may have changed
 * them since.
 */
export const holdsSave = ({
  sent,
  before,
  now,
  phoneRegion,
}: {
  readonly sent: CustomerProfileSave;
  readonly before: CustomerProfile;
  readonly now: CustomerProfile;
  readonly phoneRegion: string;
}) => {
  const missing = differingFields(sent, now, phoneRegion);
  const changed = differingFields(sent, before, phoneRegion);
  return !missing.some((field) => changed.includes(field));
};

/**
 * The draft over a profile that changed elsewhere since: what the customer
 * changed stays, and what they left alone follows the profile, so saving again
 * doesn't undo the other change. Billing details stay together, since half of
 * one address and half of another is nobody's.
 */
export const draftOverChange = ({
  draft,
  before,
  now,
  phoneRegion,
}: {
  readonly draft: ProfileDraft;
  readonly before: CustomerProfile;
  readonly now: CustomerProfile;
  readonly phoneRegion: string;
}): ProfileDraft => {
  const changed = differingFields(profileInputOf(draft), before, phoneRegion);
  const untouched = (field: (typeof comparedFields)[number]) =>
    !changed.includes(field);
  // A profile without billing details leaves the draft's country as it is.
  const current = profileDraftOf(now, phoneRegion, draft.country);
  const followed = [
    ...identityFields.filter(untouched),
    ...(billingFields.every(untouched) ? billingFields : []),
  ];
  return {
    ...draft,
    ...Object.fromEntries(followed.map((field) => [field, current[field]])),
  };
};
