import type {
  CustomerProfile,
  CustomerProfileSave,
} from "@deskohub/workspace-customer-api";
import {
  billingFieldsOf,
  identityFields,
  type ProfileDraft,
  type ProfileTextField,
  profileDraftOf,
  profileFieldOrder,
  samePhone,
} from "./profile-draft";

// What the Workspace stores for a field: a blank or left out one is empty.
// The billing kind isn't stored; it follows from the fields that are.
const storedValue = (
  profile: CustomerProfile | CustomerProfileSave,
  field: ProfileTextField
) => {
  const values: Partial<Record<ProfileTextField, unknown>> = {
    ...profile.billing,
    firstName: profile.firstName,
    lastName: profile.lastName,
    phone: profile.phone,
  };
  const value = values[field];
  return typeof value === "string" ? value : "";
};

/** Two profiles, compared as the phone region reads their phones. */
interface ProfileComparison<Left> {
  readonly left: Left;
  readonly right: CustomerProfile;
  readonly phoneRegion: string;
}

const differingFields = ({
  left,
  right,
  phoneRegion,
}: ProfileComparison<CustomerProfile | CustomerProfileSave>) =>
  profileFieldOrder.filter((field) => {
    const values = [storedValue(left, field), storedValue(right, field)];
    const [a = "", b = ""] = values;
    return field === "phone" ? !samePhone(a, b, phoneRegion) : a !== b;
  });

/** Whether two stored profiles hold the same details. */
export const sameProfile = (comparison: ProfileComparison<CustomerProfile>) =>
  differingFields(comparison).length === 0;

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
  const missing = differingFields({ left: sent, right: now, phoneRegion });
  const changed = differingFields({ left: sent, right: before, phoneRegion });
  return !missing.some((field) => changed.includes(field));
};

const billingFields = ["billingKind", ...billingFieldsOf("business")] as const;

/**
 * The draft over a profile that changed elsewhere since: what the customer
 * typed stays, and what they left alone follows the profile, so saving again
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
  // A profile without billing details leaves the draft's country as it is.
  const old = profileDraftOf(before, phoneRegion, draft.country);
  const current = profileDraftOf(now, phoneRegion, draft.country);
  const untouched = (field: keyof ProfileDraft) => draft[field] === old[field];
  const followed = [
    ...identityFields.filter(untouched),
    ...(billingFields.every(untouched) ? billingFields : []),
  ];
  return {
    ...draft,
    ...Object.fromEntries(followed.map((field) => [field, current[field]])),
  };
};
