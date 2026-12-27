import type { CustomerAccountState } from "@deskohub/workspace-customer-api";
import { Option, Result } from "effect";
import {
  type CompletionDraft,
  type CompletionTextField,
  identityFields,
  type ProfileDraftInvalid,
  validateCompletionDraft,
} from "../profile/profile-draft";
import type { ProfileSubmitState } from "../profile/profile-save";

/** The two steps of completing a profile, in order. */
export type OnboardingStep = "about-you" | "billing";

export const onboardingSteps: ReadonlyArray<OnboardingStep> = [
  "about-you",
  "billing",
];

/** About you's fields: name and phone, then the referral code when offered. */
export const aboutYouFields = (
  referralsEnabled: boolean
): ReadonlyArray<CompletionTextField> => [
  ...identityFields,
  ...(referralsEnabled ? (["referralCode"] as const) : []),
];

/** The step that shows `field`. */
export const stepOfField = (field: CompletionTextField): OnboardingStep =>
  field === "referralCode" ||
  (identityFields as ReadonlyArray<string>).includes(field)
    ? "about-you"
    : "billing";

/** The step holding the first field a refused submit names, if any. */
export const stepOfInvalid = (
  invalid: ProfileDraftInvalid<CompletionTextField>
): Option.Option<OnboardingStep> => Option.map(invalid.first, stepOfField);

/** `invalid` narrowed to `fields`, keeping their order for the first one. */
const invalidAmong = (
  invalid: ProfileDraftInvalid<CompletionTextField>,
  fields: ReadonlyArray<CompletionTextField>
): Option.Option<ProfileDraftInvalid<CompletionTextField>> => {
  const shown = fields.filter((field) => invalid.fields[field] !== undefined);
  return shown.length === 0
    ? Option.none()
    : Option.some({
        fields: Object.fromEntries(
          shown.map((field) => [field, invalid.fields[field]])
        ),
        first: Option.fromNullishOr(shown[0]),
      });
};

/**
 * What About you's Continue finds before the billing step: the problems
 * of its own fields under the contract's schema, the same check the final
 * submit runs, so a field is pointed at before the customer moves on.
 * Nothing is sent; the Workspace still decides at the submit.
 */
export const aboutYouRefusal = ({
  draft,
  invitationCode,
  phoneRegion,
  referralsEnabled,
}: {
  readonly draft: CompletionDraft;
  readonly invitationCode: string | undefined;
  readonly phoneRegion: string;
  readonly referralsEnabled: boolean;
}): Option.Option<ProfileDraftInvalid<CompletionTextField>> =>
  Result.match(validateCompletionDraft(draft, invitationCode, phoneRegion), {
    onSuccess: () => Option.none(),
    onFailure: (invalid) =>
      invalidAmong(invalid, aboutYouFields(referralsEnabled)),
  });

/**
 * What an onboarding step shows for the account: its form while the
 * account needs a profile, the finish once this flow created it, and
 * otherwise nothing, leaving for the tab it opened over.
 */
export type OnboardingView = "form" | "finish" | "leave";

/**
 * A linked account is this flow's once its completion succeeded, or once the
 * profile holds what was typed after a completion that is still open. Until
 * then the form stays: the profile came from an earlier attempt or another
 * device, and what was typed isn't saved.
 */
export const onboardingView = ({
  account,
  completion,
  unsettled,
  unsaved,
}: {
  readonly account: CustomerAccountState;
  readonly completion: ProfileSubmitState;
  /** Whether an earlier completion got an unclear answer. */
  readonly unsettled: boolean;
  /** Whether the account's profile lacks something that was typed. */
  readonly unsaved: boolean;
}): OnboardingView => {
  if (account.kind === "completion-required") return "form";
  if (account.kind !== "linked") return "leave";
  if (completion._tag === "Done") return "finish";
  if (completion._tag !== "Submitting" && !unsettled) return "leave";
  return unsaved ? "form" : "finish";
};
