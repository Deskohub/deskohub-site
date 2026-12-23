import type {
  CustomerAccountState,
  CustomerProfile,
  CustomerProfileCompletion,
  CustomerProfileSave,
  ProfileCompletionReferralOutcome,
} from "@deskohub/workspace-customer-api";
import { Cause, Data, Effect, Match, Option, Predicate } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { CustomerApi } from "../../customer-api/customer-api.service";
import {
  accountAtom,
  customerDataRuntime,
  readAccount,
} from "../../customer-api/customer-data-runtime";
import {
  CustomerWriteUnconfirmed,
  customerWrite,
} from "../../customer-api/customer-request";
import {
  type CustomerRequestFailure,
  CustomerViewError,
  toCustomerViewError,
} from "../../customer-api/customer-view-error";
import {
  clearStoredCompletionEdits,
  completionEditsAtom,
  completionUnsettledAtom,
  onboardingSessionIdAtom,
} from "../onboarding/onboarding-edits";
import {
  type CompletionDraft,
  type CompletionTextField,
  completionDraftOf,
  type ProfileDraft,
  type ProfileDraftInvalid,
  type ProfileTextField,
  profileDraftOf,
  validateCompletionDraft,
  validateProfileDraft,
} from "./profile-draft";
import {
  draftOverChange,
  holdsDraft,
  holdsSave,
  sameProfile,
} from "./profile-save-check";

/** The draft can't be saved: nothing was sent. */
export class ProfileDraftRejected<
  F extends CompletionTextField,
> extends Data.TaggedError("ProfileDraftRejected")<{
  readonly invalid: ProfileDraftInvalid<F>;
}> {}

/** Completion refused the referral code; nothing was created. */
export class ReferralCodeUnavailable extends Data.TaggedError(
  "ReferralCodeUnavailable"
) {}

/**
 * The answer to a save or completion was unclear, and the account read after
 * it doesn't hold what was sent.
 */
class ProfileNotSaved extends Data.TaggedError("ProfileNotSaved") {}

/**
 * What the customer changed and hasn't saved: none while the form shows the
 * saved profile. The Profile and Billing screens edit this one draft, so a
 * save from either sends both screens' fields. Kept per account registry.
 */
export const profileEditsAtom = Atom.make(Option.none<ProfileDraft>()).pipe(
  Atom.keepAlive
);

/**
 * The saved profile a form edits, the region its phone is read in (the
 * phone region of the account's saved language, `accountPhoneRegion`), and
 * the device's country, where a new billing address starts.
 */
export interface EditedProfile {
  readonly profile: CustomerProfile;
  readonly phoneRegion: string;
  readonly deviceCountry: string;
}

/** The draft a form shows: the customer's edits, else the saved profile. */
export const currentDraft = (
  edits: Option.Option<ProfileDraft>,
  { profile, phoneRegion, deviceCountry }: EditedProfile
): ProfileDraft =>
  Option.getOrElse(edits, () =>
    profileDraftOf(profile, phoneRegion, deviceCountry)
  );

/** Whether leaving now would lose changes, compared as they'd be stored. */
export const hasUnsavedChanges = (
  edits: Option.Option<ProfileDraft>,
  { profile, phoneRegion }: Pick<EditedProfile, "profile" | "phoneRegion">
) => Option.exists(edits, (draft) => !holdsDraft(profile, draft, phoneRegion));

/** The draft after a change to some of its fields. */
export const editedDraft = (
  edits: Option.Option<ProfileDraft>,
  edited: EditedProfile,
  change: Partial<ProfileDraft>
): Option.Option<ProfileDraft> =>
  Option.some({ ...currentDraft(edits, edited), ...change });

// The account as read again after a write; a failed read leaves `None`.
const rereadAccount = (get: Atom.FnContext) =>
  get.result(accountAtom, { suspendOnWaiting: true }).pipe(Effect.option);

const isLinkRequired = (error: unknown) =>
  Predicate.isTagged(error, "CustomerAccountLinkRequired");

// The account no longer has a usable profile: read it again so the screen
// gates on what it is now.
const refreshAccountWhenLinkRequired =
  (get: Atom.FnContext) =>
  <A, E, R>(write: Effect.Effect<A, E, R>) =>
    Effect.tapError(write, (error) =>
      Effect.sync(() => get.refresh(accountAtom)).pipe(
        Effect.when(Effect.succeed(isLinkRequired(error)))
      )
    );

// Once the account read again shows the saved state, the form shows what the
// server stored (it may have normalized a value), so the edits go. They stay
// when that read fails or shows no profile, so nothing typed is lost.
const clearEditsOnceShown = <D>(
  get: Atom.FnContext,
  edits: Atom.Writable<Option.Option<D>>
) =>
  rereadAccount(get).pipe(
    Effect.tap((account) =>
      Effect.sync(() => get.set(edits, Option.none())).pipe(
        Effect.when(
          Effect.succeed(
            Option.exists(account, ({ kind }) => kind === "linked")
          )
        )
      )
    ),
    Effect.asVoid
  );

/** An account whose read says whether a profile is there. */
type KnownAccount = Exclude<
  CustomerAccountState,
  { readonly kind: "authenticated-unavailable" }
>;

const isKnownAccount = (
  account: CustomerAccountState
): account is KnownAccount => account.kind !== "authenticated-unavailable";

/**
 * The account after a write with an unclear answer, which `cause` holds. It is
 * read beside `accountAtom`: when it can't be read, or is answered without its
 * profile, the form and its message stay on screen and the write stays
 * unconfirmed.
 */
const accountAfterUnclear = (cause: unknown) =>
  readAccount.pipe(
    Effect.option,
    Effect.map(Option.filter(isKnownAccount)),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new CustomerWriteUnconfirmed({ cause })),
        onSome: Effect.succeed<KnownAccount>,
      })
    )
  );

// The account can't hold the profile any more: the screen gates on it.
const showAccountInstead = (get: Atom.FnContext, cause: unknown) =>
  Effect.sync(() => get.refresh(accountAtom)).pipe(
    Effect.andThen(rereadAccount(get)),
    Effect.andThen(Effect.fail(new CustomerWriteUnconfirmed({ cause })))
  );

// The profile the form shows, which the save was made from.
const shownProfile = (get: Atom.FnContext) =>
  AsyncResult.value(get.registry.get(accountAtom)).pipe(
    Option.flatMap((account) =>
      account.kind === "linked" ? Option.some(account.profile) : Option.none()
    )
  );

/**
 * An unclear save, settled against the profile the account holds now: saved
 * once it holds every change. Otherwise the edits stay, over whatever another
 * device changed in the meantime.
 */
const settleSave =
  ({
    get,
    sent,
    before,
    phoneRegion,
  }: {
    readonly get: Atom.FnContext;
    readonly sent: CustomerProfileSave;
    readonly before: Option.Option<CustomerProfile>;
    readonly phoneRegion: string;
  }) =>
  (cause: unknown) =>
    Effect.gen(function* () {
      const account = yield* accountAfterUnclear(cause);
      if (account.kind !== "linked")
        return yield* showAccountInstead(get, cause);
      const now = account.profile;
      const shown = Option.getOrElse(before, () => now);
      if (holdsSave({ sent, before: shown, now, phoneRegion })) return;
      if (!sameProfile(shown, now, phoneRegion)) {
        get.registry.update(
          profileEditsAtom,
          Option.map((draft) =>
            draftOverChange({ draft, before: shown, now, phoneRegion })
          )
        );
        get.refresh(accountAtom);
        yield* rereadAccount(get);
      }
      return yield* new ProfileNotSaved();
    });

/**
 * An unclear completion, settled against the account: completed once its
 * profile holds everything that was sent. A profile with other details came
 * from another attempt or device, so this one isn't saved, and `accountAtom`
 * keeps the account the form shows. The referral outcome is unknown here: the
 * Workspace drops a code without a word when the account was already linked.
 */
const settleCompletion =
  ({
    get,
    sent,
    phoneRegion,
  }: {
    readonly get: Atom.FnContext;
    readonly sent: CustomerProfileSave;
    readonly phoneRegion: string;
  }) =>
  (cause: unknown) =>
    Effect.gen(function* () {
      get.set(completionUnsettledAtom, true);
      const account = yield* accountAfterUnclear(cause);
      const completed: CustomerProfileCompletion = { status: "completed" };
      if (account.kind === "completion-required")
        return yield* new ProfileNotSaved();
      if (account.kind !== "linked")
        return yield* showAccountInstead(get, cause);
      return sameProfile(sent, account.profile, phoneRegion)
        ? completed
        : yield* new ProfileNotSaved();
    });

/** What a save submits: the draft and the region its phone is read in. */
export interface ProfileSave {
  readonly draft: ProfileDraft;
  readonly phoneRegion: string;
}

// The Workspace saves the profile and then reads it back, so "unavailable" can
// follow a save that was applied, as a lost answer can.
const whenUnclear = <A, E, R>(
  settle: (cause: unknown) => Effect.Effect<A, E, R>
) => ({
  CustomerServiceUnavailable: settle,
  CustomerWriteUnconfirmed: settle,
});

/**
 * Saves the complete profile (PUT /account/profile) from a draft. Invalid
 * drafts fail with the fields to fix before anything is sent. The account is
 * read again after the save and when it turns out to need linking, and an
 * unclear answer is settled by what the account then holds. The save sends
 * the whole profile, so sending it again changes nothing more.
 */
export const saveProfileAtom = customerDataRuntime
  .fn(({ draft, phoneRegion }: ProfileSave, get) =>
    Effect.fromResult(validateProfileDraft(draft, phoneRegion)).pipe(
      Effect.mapError(
        (invalid) => new ProfileDraftRejected<ProfileTextField>({ invalid })
      ),
      Effect.flatMap((payload) =>
        Effect.flatMap(Effect.service(CustomerApi), (api) =>
          api.account.updateProfile({ payload })
        ).pipe(
          customerWrite,
          refreshAccountWhenLinkRequired(get),
          Effect.asVoid,
          Effect.catchTags(
            whenUnclear(
              settleSave({
                get,
                sent: payload,
                before: shownProfile(get),
                phoneRegion,
              })
            )
          )
        )
      ),
      Effect.tap(() => Effect.sync(() => get.refresh(accountAtom))),
      Effect.tap(() => clearEditsOnceShown(get, profileEditsAtom)),
      // A save has no referral outcome, unlike a completion.
      Effect.as(Option.none<ProfileCompletionReferralOutcome>())
    )
  )
  .pipe(Atom.keepAlive);

/**
 * What a completion submits: the draft, the code it was prefilled with, and
 * the region its phone is read in.
 */
export interface ProfileCompletion {
  readonly draft: CompletionDraft;
  readonly invitationCode: string | undefined;
  readonly phoneRegion: string;
}

/**
 * Creates the customer profile (POST /account/profile) and reads the account
 * again so the gates move to the linked account. Succeeds with the referral
 * code's outcome when one was submitted.
 */
export const completeProfileAtom = customerDataRuntime
  .fn(({ draft, invitationCode, phoneRegion }: ProfileCompletion, get) => {
    const sessionId = get.registry.get(onboardingSessionIdAtom);
    return Effect.fromResult(
      validateCompletionDraft(draft, invitationCode, phoneRegion)
    ).pipe(
      Effect.mapError(
        (invalid) => new ProfileDraftRejected<CompletionTextField>({ invalid })
      ),
      Effect.flatMap((payload) =>
        Effect.flatMap(Effect.service(CustomerApi), (api) =>
          api.account.completeProfile({ headers: {}, payload })
        ).pipe(
          customerWrite,
          refreshAccountWhenLinkRequired(get),
          Effect.catchTags(
            whenUnclear(settleCompletion({ get, sent: payload, phoneRegion }))
          ),
          Effect.flatMap((answer) =>
            Match.value(answer).pipe(
              Match.discriminatorsExhaustive("status")({
                completed: ({ referral }) =>
                  Effect.succeed(Option.fromNullishOr(referral)),
                "referral-code-unavailable": () =>
                  Effect.fail(new ReferralCodeUnavailable()),
              })
            )
          ),
          Effect.tap(() => clearStoredCompletionEdits(sessionId)),
          Effect.tap(() =>
            Effect.sync(() => get.set(completionUnsettledAtom, false))
          ),
          Effect.tap(() => Effect.sync(() => get.refresh(accountAtom)))
        )
      ),
      Effect.tap(() => clearEditsOnceShown(get, completionEditsAtom))
    );
  })
  .pipe(Atom.keepAlive);

/**
 * The completion draft a form shows: edits, else the invitation prefill
 * with billing in the device's country.
 */
export const currentCompletionDraft = (
  edits: Option.Option<CompletionDraft>,
  invitationCode: string | undefined,
  deviceCountry: string
) =>
  Option.getOrElse(edits, () =>
    completionDraftOf(invitationCode, deviceCountry)
  );

/** The invitation code a completion-required account came with. */
export const invitationCodeOf = (account: CustomerAccountState) =>
  account.kind === "completion-required" ? account.referralCode : undefined;

/** What a profile form shows about its last save or completion. */
export type ProfileSubmitState = Data.TaggedEnum<{
  Idle: Record<never, never>;
  Submitting: Record<never, never>;
  Done: {
    readonly referral: Option.Option<ProfileCompletionReferralOutcome>;
  };
  /**
   * Fields to fix; nothing was sent or created. `attempt` tells refusals
   * apart, so a form can focus again after the same refusal.
   */
  Invalid: {
    readonly invalid: ProfileDraftInvalid<CompletionTextField>;
    readonly attempt: object;
  };
  /**
   * The answer was unclear and the account, read again, doesn't hold what was
   * sent. What the customer typed stays.
   */
  NotSaved: Record<never, never>;
  /**
   * The request failed. `LinkRequired` means the account was read again and
   * gates anew; `Unconfirmed` that nobody knows whether it was saved, since
   * the account couldn't be read again either.
   */
  Failed: { readonly error: CustomerViewError };
}>;

export const ProfileSubmitState = Data.taggedEnum<ProfileSubmitState>();

const referralFieldInvalid: ProfileDraftInvalid<CompletionTextField> = {
  fields: { referralCode: "invalid" },
  first: Option.some("referralCode"),
};

type SubmitFailure =
  | ProfileDraftRejected<CompletionTextField>
  | ReferralCodeUnavailable
  | ProfileNotSaved
  | CustomerRequestFailure;

const isDraftRefusal = (
  error: SubmitFailure
): error is
  | ProfileDraftRejected<CompletionTextField>
  | ReferralCodeUnavailable =>
  Predicate.isTagged(error, "ProfileDraftRejected") ||
  Predicate.isTagged(error, "ReferralCodeUnavailable");

const invalidOf = (
  refusal: ProfileDraftRejected<CompletionTextField> | ReferralCodeUnavailable
) =>
  Match.value(refusal).pipe(
    Match.tagsExhaustive({
      ProfileDraftRejected: ({ invalid }) => invalid,
      ReferralCodeUnavailable: () => referralFieldInvalid,
    })
  );

const submitFailureState = (error: SubmitFailure): ProfileSubmitState => {
  if (isDraftRefusal(error))
    return ProfileSubmitState.Invalid({
      invalid: invalidOf(error),
      attempt: error,
    });
  return Predicate.isTagged(error, "ProfileNotSaved")
    ? ProfileSubmitState.NotSaved()
    : ProfileSubmitState.Failed({ error: toCustomerViewError(error) });
};

const failureState = (cause: Cause.Cause<SubmitFailure>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () =>
      ProfileSubmitState.Failed({ error: CustomerViewError.Unexpected() }),
    onSome: submitFailureState,
  });

/**
 * The state of a save or completion result. A refused referral code is an
 * invalid referral code field, so the form focuses it.
 */
export const profileSubmitState = (
  result: AsyncResult.AsyncResult<
    Option.Option<ProfileCompletionReferralOutcome>,
    SubmitFailure
  >
): ProfileSubmitState =>
  result.waiting
    ? ProfileSubmitState.Submitting()
    : Match.value(result).pipe(
        Match.tagsExhaustive({
          Initial: () => ProfileSubmitState.Idle(),
          Success: ({ value }) => ProfileSubmitState.Done({ referral: value }),
          Failure: ({ cause }) => failureState(cause),
        })
      );
