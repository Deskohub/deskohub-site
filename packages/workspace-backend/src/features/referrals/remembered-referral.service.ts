import type { DotyposCustomerId } from "@deskohub/dotypos";
import { ReferralCode } from "@deskohub/workspace-customer-api/referral-code";
import { CustomerAccountAccessError } from "@deskohub/workspace-domain/features/account/customer-account";
import { Context, Data, Effect, Layer, Schema } from "effect";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import {
  type CanonicalPromotionCode,
  canonicalPromotionCodeSchema,
} from "../discounts/contracts";
import { ReferralService } from "./referral.service";
import { referralFailureLogFields } from "./referral-failure";
import { ReferralReleaseGate } from "./referral-release-gate";

/**
 * Whose referral the remembered code serves. Booking for someone else never
 * settles the booker's code.
 */
type Booker =
  /** The linked customer an account page or action resolved for the session. */
  | { readonly kind: "account"; readonly customerId: DotyposCustomerId }
  /**
   * A checkout order. The booker is the signed-in account's linked customer.
   * When the session no longer has one, such as after signing out before
   * paying, the booked customer stands in, and a paid order settles it.
   */
  | {
      readonly kind: "order";
      readonly paid: boolean;
      readonly bookedCustomerId?: DotyposCustomerId;
    };

/** Who a checkout booking is for. */
type BookingFor =
  | { readonly for: "account"; readonly customerId: DotyposCustomerId }
  | { readonly for: "someone-else" };

/** What a checkout booking takes from the remembered code. */
export type RememberedReferralForBooking =
  /** Nothing: no usable code, a withheld program, or a failed check. */
  | { readonly kind: "none" }
  /**
   * The account's own booking takes its referral. It carries the code while
   * the code is eligible; an already accepted referral needs none.
   */
  | {
      readonly kind: "carried";
      readonly referralCode?: CanonicalPromotionCode;
    }
  /** A booking for someone else prefills the Pay page's code box. */
  | { readonly kind: "prefill"; readonly code: CanonicalPromotionCode };

export class RememberedReferralError extends Data.TaggedError(
  "RememberedReferralError"
)<{ readonly cause: unknown }> {}

interface IRememberedReferral {
  /**
   * The code this browser remembers from a shared link or an accepted
   * checkout code, for account sign-up to record or prefill. Undefined when
   * there is none, while the referral program is withheld, or when it can't
   * be read.
   */
  readonly code: Effect.Effect<ReferralCode | undefined>;
  /**
   * What a checkout booking takes from the remembered code: the account's own
   * booking carries an eligible referral, and a booking for someone else gets
   * a usable code as the code box prefill. A failure takes nothing.
   */
  readonly forBooking: (
    booking: BookingFor
  ) => Effect.Effect<RememberedReferralForBooking>;
  /**
   * Remembers a referral code the customer typed and checkout accepted,
   * replacing any shared-link code, so an order edit keeps it. Server Actions
   * and route handlers only; nothing is written while the program is
   * withheld.
   */
  readonly remember: (
    code: CanonicalPromotionCode
  ) => Effect.Effect<void, RememberedReferralError>;
  /**
   * Forgets the remembered code once the booker's referral is settled.
   * Server Actions and route handlers only. Checks only when a code is
   * remembered; a failure keeps the code and never fails the caller.
   */
  readonly forgetIfSettled: (booker: Booker) => Effect.Effect<void>;
  /**
   * Whether a remembered code is settled for the booker, for a Server
   * Component page, which can't write cookies and renders
   * `ForgetRememberedReferralCode` instead. False without a code or when the
   * check fails.
   */
  readonly isSettled: (booker: Booker) => Effect.Effect<boolean>;
}

/**
 * The referral code a browser remembers, and what bookings and accounts do
 * with it. Every read follows the request's referral release decision.
 */
export class RememberedReferral extends Context.Service<
  RememberedReferral,
  IRememberedReferral
>()("@deskohub-workspace/referrals/RememberedReferral") {
  /** Reads browser storage when checkout settlement is evaluated by the API. */
  static codeFromStorage = (
    jar: ReferralCodeJar,
    recover = catchRecoverableCause
  ) =>
    readRememberedCode(jar, ReferralReleaseGate.isOpen).pipe(
      keepRememberedCodeOnFailure(recover, undefined)
    );

  /**
   * `remember` for browser storage alone, when the API accepted the code. It
   * needs only the release decision, not the referral or account services.
   */
  static rememberInStorage = (jar: ReferralCodeJar) =>
    rememberCode(jar, ReferralReleaseGate.isOpen);

  /**
   * A client application that keeps the remembered code itself and sends it
   * with each request, such as the native app through the customer HTTP API.
   * `code` is the value the client sent, checked like a cookie value; reads
   * follow the referral release decision as the cookie's do. Writes do
   * nothing: the client owns its storage and forgets its code when a
   * response reports the referral settled.
   */
  static fromClient = (
    code: string | undefined,
    recover = catchRecoverableCause
  ) =>
    Layer.effect(
      this,
      makeRememberedReferral(clientHeldJar(code), recover).pipe(
        Effect.map(
          (remembered): IRememberedReferral => ({
            ...remembered,
            remember: () => Effect.void,
            forgetIfSettled: () => Effect.void,
          })
        )
      )
    );

  /** A channel without a browser, such as an AI agent's tool call. */
  static none = Layer.succeed(this, {
    code: Effect.undefined,
    forBooking: () => Effect.succeed(none),
    remember: () => Effect.void,
    forgetIfSettled: () => Effect.void,
    isSettled: () => Effect.succeed(false),
  } satisfies IRememberedReferral);

  /**
   * A cookie held in `cookie`, for tests. With `writable: false` every write
   * fails, as Next.js refuses cookie writes while it renders a Server
   * Component or prerenders a page.
   */
  static inMemory = (
    cookie: InMemoryReferralCookie,
    options: { readonly writable?: boolean } = {},
    recover = catchRecoverableCause
  ) =>
    Layer.effect(
      this,
      makeRememberedReferral(
        inMemoryJar(cookie, options.writable ?? true),
        recover
      )
    );
}

/** The cookie value a browser sends; a write replaces it. */
export type InMemoryReferralCookie = { value?: string };

/** The storage behind the remembered code. */
export interface ReferralCodeJar {
  readonly read: Effect.Effect<string | undefined, RememberedReferralError>;
  readonly write: (
    code: ReferralCode
  ) => Effect.Effect<void, RememberedReferralError>;
  readonly clear: Effect.Effect<void, RememberedReferralError>;
}

export function makeRememberedReferral(
  jar: ReferralCodeJar,
  recover = catchRecoverableCause
) {
  const keepOnFailure = <B>(fallback: B) =>
    keepRememberedCodeOnFailure(recover, fallback);

  return Effect.gen(function* () {
    const release = yield* ReferralReleaseGate;
    const referrals = yield* ReferralService;
    const currentAccount = yield* CurrentCustomerAccount;

    const read = readRememberedCode(jar, release.isOpen);

    const isBookerSettled = Effect.fn(function* (booker: Booker) {
      if (booker.kind === "account") {
        return yield* referrals.hasSettledReferral({
          dotyposCustomerId: booker.customerId,
        });
      }
      const standing = yield* currentAccount.peek;
      switch (standing.kind) {
        case "linked":
          return yield* referrals.hasSettledReferral({
            dotyposCustomerId: standing.account.dotyposCustomerId,
          });
        // An account without a profile yet has no referral of its own.
        case "unlinked":
        case "review":
          return false;
        case "unverified":
          // As the session read reports it.
          return yield* new CustomerAccountAccessError({
            reason: "unverified-email",
          });
        case "unavailable":
          return yield* standing.failure;
        // A session awaiting deletion can't book, so the order stands in.
        case "signed-out":
        case "deletion-pending":
          break;
      }
      if (booker.paid) return true;
      if (booker.bookedCustomerId === undefined) return false;
      return yield* referrals.hasSettledReferral({
        dotyposCustomerId: booker.bookedCustomerId,
      });
    });

    // Without a remembered code there is nothing to settle, so the booker's
    // history is not read.
    const isRememberedCodeSettled = (booker: Booker) =>
      read.pipe(
        Effect.flatMap((code) =>
          code === undefined ? Effect.succeed(false) : isBookerSettled(booker)
        )
      );

    return {
      code: read.pipe(keepOnFailure(undefined)),
      forBooking: Effect.fn("RememberedReferral.forBooking")(function* (
        booking: BookingFor
      ) {
        const code = yield* read;
        if (code === undefined) return none;
        if (booking.for === "account") {
          const evaluation = yield* referrals
            .evaluateCheckoutReferral({
              code,
              dotyposCustomerId: booking.customerId,
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logInfo(
                  "Checkout referral code was not carried",
                  referralFailureLogFields(error)
                ).pipe(Effect.as(undefined))
              )
            );
          if (evaluation === undefined) return none;
          return (
            evaluation.kind === "eligible"
              ? {
                  kind: "carried",
                  referralCode: canonicalPromotionCodeSchema.make(
                    evaluation.code
                  ),
                }
              : { kind: "carried" }
          ) satisfies RememberedReferralForBooking;
        }
        const availableCode = yield* referrals
          .findAvailableCode({ code })
          .pipe(
            Effect.catch((error) =>
              Effect.logInfo(
                "Checkout referral code prefill was skipped",
                referralFailureLogFields(error)
              ).pipe(Effect.as(undefined))
            )
          );
        if (availableCode === undefined) return none;
        return {
          kind: "prefill",
          code: canonicalPromotionCodeSchema.make(availableCode),
        } satisfies RememberedReferralForBooking;
      }, keepOnFailure(none)),
      remember: rememberCode(jar, release.isOpen),
      forgetIfSettled: Effect.fn("RememberedReferral.forgetIfSettled")(
        function* (booker: Booker) {
          if (yield* isRememberedCodeSettled(booker)) yield* jar.clear;
        },
        keepOnFailure(undefined)
      ),
      isSettled: Effect.fn("RememberedReferral.isSettled")(function* (
        booker: Booker
      ) {
        return yield* isRememberedCodeSettled(booker);
      }, keepOnFailure(false)),
    } satisfies IRememberedReferral;
  });
}

const readRememberedCode = <R>(
  jar: ReferralCodeJar,
  isOpen: Effect.Effect<boolean, never, R>
) =>
  isOpen.pipe(
    Effect.flatMap((released) =>
      released
        ? jar.read.pipe(Effect.map(decodeReferralCode))
        : Effect.undefined
    )
  );

const rememberCode = <R>(
  jar: ReferralCodeJar,
  isOpen: Effect.Effect<boolean, never, R>
) =>
  Effect.fn("RememberedReferral.remember")(function* (
    code: CanonicalPromotionCode
  ) {
    if (!(yield* isOpen)) return;
    const referralCode = decodeReferralCode(code);
    if (referralCode !== undefined) yield* jar.write(referralCode);
  });

const keepRememberedCodeOnFailure = <B>(
  recover: typeof catchRecoverableCause,
  fallback: B
) =>
  recover(() =>
    Effect.logWarning("Remembered referral code unavailable").pipe(
      Effect.annotateLogs({
        code: "referrals.remembered-referral.unavailable",
      }),
      Effect.as(fallback)
    )
  );

const none: RememberedReferralForBooking = { kind: "none" };

function clientHeldJar(code: string | undefined): ReferralCodeJar {
  return {
    read: Effect.succeed(code),
    write: () => Effect.void,
    clear: Effect.void,
  };
}

function inMemoryJar(
  cookie: InMemoryReferralCookie,
  writable: boolean
): ReferralCodeJar {
  const write = (value: string | undefined) =>
    writable
      ? Effect.sync(() => {
          cookie.value = value;
        })
      : Effect.fail(
          new RememberedReferralError({
            cause: new Error("Cookies can't be written while rendering."),
          })
        );
  return {
    read: Effect.sync(() => cookie.value),
    write,
    clear: write(undefined),
  };
}

const decodeReferralCode = (value: string | undefined) => {
  const normalized = value?.trim().toUpperCase();
  return Schema.is(ReferralCode)(normalized) ? normalized : undefined;
};
