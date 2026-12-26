import { parsePhoneNumber } from "@deskohub/phone-number";
import { Option } from "effect";
import {
  type ProfileSource,
  toProfileFormValues,
} from "@/features/account/components/profile-form-model";
import type {
  CustomerProfile,
  CustomerProfileInput,
} from "@/features/account/contracts";
import type { Locale } from "@/features/i18n";
import { defaultPhoneRegion } from "@/features/i18n/phone-region";

/**
 * A profile's fields as the Workspace stores them: trimmed text, a phone as
 * its phone number, and "" for a blank field. The billing kind isn't stored,
 * it follows from the billing fields that are, and a referral code is never
 * part of the profile.
 */
const storedFields = (profile: ProfileSource, locale: Locale) => {
  const {
    billingKind: _billingKind,
    referralCode: _referralCode,
    phone,
    ...text
  } = toProfileFormValues(profile);
  return Object.values({
    ...text,
    phone: Option.getOrElse(
      parsePhoneNumber(phone, defaultPhoneRegion(locale)),
      () => phone
    ),
  }).map((value) => value.trim());
};

/**
 * Whether the profile read after a save holds what was sent. With the profile
 * the save was made from (`before`), only the fields the save changed count,
 * since another device may have changed the others. Without one, or when the
 * save changed nothing, every field has to match.
 */
export const holdsProfileSave = ({
  sent,
  before,
  now,
  locale,
}: {
  readonly sent: CustomerProfileInput;
  readonly before: ProfileSource | undefined;
  readonly now: CustomerProfile;
  readonly locale: Locale;
}) => {
  const wanted = storedFields(sent, locale);
  const held = storedFields(now, locale);
  const previous = before && storedFields(before, locale);
  const changed = wanted.map((value, field) => value !== previous?.[field]);
  const savedNothingNew = !changed.includes(true);
  return wanted.every(
    (value, field) =>
      value === held[field] || !(savedNothingNew || changed[field])
  );
};
