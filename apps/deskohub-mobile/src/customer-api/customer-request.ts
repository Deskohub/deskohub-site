import { CustomerRateLimited } from "@deskohub/workspace-customer-api";
import {
  Cause,
  Data,
  DateTime,
  Duration,
  Effect,
  Exit,
  identity,
  Option,
  Predicate,
  Ref,
} from "effect";
import type { Atom } from "effect/reactivity";
import { AccountReadBudget } from "./account-read-budget";
import { CustomerSessionCheck } from "./customer-api.service";
import { CustomerRequestDispatch } from "./customer-request-dispatch";

/**
 * How long one customer request may take. Dotypos-backed answers can be slow,
 * so this is generous; the server keeps running a mutation the app gave up
 * on, which is why a write that times out is unconfirmed, not failed.
 */
export const customerRequestTimeout = Duration.seconds(15);

/** A read got no answer in time. Nothing changed; it can be tried again. */
export class CustomerRequestTimedOut extends Data.TaggedError(
  "CustomerRequestTimedOut"
) {}

/**
 * A write may have been applied: it timed out, its connection broke, or its
 * answer was unreadable. Read the server state again before acting on it.
 */
export class CustomerWriteUnconfirmed extends Data.TaggedError(
  "CustomerWriteUnconfirmed"
)<{ readonly cause?: unknown }> {}

// The customer API answers 401 with `CustomerSessionRequired`; Better Auth's
// own endpoints with `CustomerAuthRejected` "unauthorized".
const isSessionGone = (error: unknown) =>
  Predicate.isTagged(error, "CustomerSessionRequired") ||
  (Predicate.isTagged(error, "CustomerAuthRejected") &&
    Predicate.hasProperty(error, "reason") &&
    error.reason === "unauthorized");

/**
 * On 401 the data layer asks the auth state to read the session again; the
 * sign-in guard redirects only if it is really gone.
 */
const recheckSessionWhenRequired = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.tapError(effect, (error) =>
    recheckSession.pipe(Effect.when(Effect.succeed(isSessionGone(error))))
  );

const recheckSession = Effect.flatMap(
  Effect.service(CustomerSessionCheck),
  (session) => session.recheck
);

export interface CustomerReadOptions {
  /**
   * Whether the server counts the endpoint as an account read (the account,
   * history, status, access): it then spends the account's advisory read
   * budget.
   */
  readonly accountRead: boolean;
  /** Whether an account read is sent even while the server refuses them. */
  readonly sentWhileRefused?: boolean;
}

/**
 * Runs one customer API read the way every screen should: bounded by the
 * request timeout, and re-checking the session on 401. Each attempt of an
 * account read counts against the read budget, and while the server refuses
 * them it isn't sent at all, unless `sentWhileRefused`. Transient transport
 * failures were already retried once by the client.
 */
export const customerRead =
  ({ accountRead, sentWhileRefused = false }: CustomerReadOptions) =>
  <A, E, R>(request: Effect.Effect<A, E, R>) =>
    request.pipe(
      Effect.timeoutOrElse({
        duration: customerRequestTimeout,
        orElse: () => Effect.fail(new CustomerRequestTimedOut()),
      }),
      Effect.provideServiceEffect(
        CustomerRequestDispatch,
        readDispatch({ accountRead })
      ),
      refusedOnDeviceClock,
      accountRead ? remembersRefusal : identity,
      accountRead && !sentWhileRefused ? heldWhileRefused : identity,
      recheckSessionWhenRequired
    );

// Whatever asked for the read (a screen opening, coming back to it, or the
// customer), it waits out the time the server gave when it refused any of them.
const heldWhileRefused = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const budget = yield* AccountReadBudget;
    const left = yield* budget.refusalRemaining;
    if (Option.isSome(left)) return yield* yield* refusalFor(left.value);
    return yield* request;
  });

const remembersRefusal = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.tapError(request, (error) =>
    Option.match(refusalDelayOf(error), {
      onNone: () => Effect.void,
      onSome: (delay) =>
        Effect.flatMap(Effect.service(AccountReadBudget), (budget) =>
          budget.refuseFor(delay)
        ),
    })
  );

// How long the server refuses for, by its own clock. A `retryAt` alone can't
// tell: the device's clock may be minutes away from the server's.
const refusalDelayOf = (error: unknown) =>
  error instanceof CustomerRateLimited && error.retryAfterSeconds !== undefined
    ? Option.some(Duration.seconds(error.retryAfterSeconds))
    : Option.none();

// A refusal for `delay` from now, its end in the device's own time.
const refusalFor = (delay: Duration.Duration) =>
  Effect.map(
    DateTime.now,
    (now) =>
      new CustomerRateLimited({
        retryAt: DateTime.formatIso(DateTime.addDuration(now, delay)),
        retryAfterSeconds: Math.ceil(Duration.toSeconds(delay)),
      })
  );

// Screens say when to try again as the customer's own clock will show it.
const refusedOnDeviceClock = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.catch(request, (error) =>
    Option.match(refusalDelayOf(error), {
      onNone: () => Effect.fail(error),
      // The error is a `CustomerRateLimited`, and stays one.
      onSome: (delay) =>
        Effect.flatMap(refusalFor(delay), (refusal) =>
          Effect.fail(refusal as E)
        ),
    })
  );

// Every attempt of an account read spends the budget; others spend none.
const readDispatch = ({ accountRead }: CustomerReadOptions) =>
  Effect.map(Effect.service(AccountReadBudget), (budget) => ({
    onSend: budget.spend.pipe(
      Effect.when(Effect.succeed(accountRead)),
      Effect.asVoid
    ),
  }));

const unansweredReasons = new Set([
  "TransportError",
  // The answer's body couldn't be read.
  "DecodeError",
  "EmptyBodyError",
  // An answer the contract doesn't declare, such as a gateway 502 or 504.
  "StatusCodeError",
]);

// No answer, or one that couldn't be read. Once the request left the device,
// the server may have applied the write either way; a `SchemaError` then comes
// from decoding the answer (an invalid payload fails before sending).
const isUnanswered = (error: unknown) =>
  (Predicate.isTagged(error, "HttpClientError") &&
    Predicate.hasProperty(error, "reason") &&
    Predicate.hasProperty(error.reason, "_tag") &&
    typeof error.reason._tag === "string" &&
    unansweredReasons.has(error.reason._tag)) ||
  Predicate.isTagged(error, "SchemaError");

/**
 * Runs one customer API write: bounded by the request timeout, never retried,
 * and failing with `CustomerWriteUnconfirmed` when it was sent but its outcome
 * is unknown. A write that never left the device keeps its own failure (or
 * `CustomerRequestTimedOut`): nothing was applied.
 */
export const customerWrite = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.Do.pipe(
    Effect.bind("sent", () => Ref.make(false)),
    Effect.bind("answer", ({ sent }) => sendWrite({ request, sent })),
    Effect.map(({ answer }) => answer),
    recheckSessionWhenRequired
  );

// Sends the write once, recording when it leaves the device.
const sendWrite = <A, E, R>({
  request,
  sent,
}: {
  readonly request: Effect.Effect<A, E, R>;
  readonly sent: Ref.Ref<boolean>;
}) =>
  request.pipe(
    Effect.provideService(CustomerRequestDispatch, {
      onSend: Ref.set(sent, true),
    }),
    Effect.timeoutOrElse({
      duration: customerRequestTimeout,
      orElse: () =>
        unconfirmedOnceSent({ sent, failure: new CustomerRequestTimedOut() }),
    }),
    refusedOnDeviceClock,
    Effect.catchIf(isUnanswered, (failure) =>
      unconfirmedOnceSent({ sent, failure, cause: failure })
    )
  );

// Keeps `failure` for a write that never left the device; once it was sent,
// its outcome is unknown.
const unconfirmedOnceSent = <F>({
  sent,
  failure,
  cause,
}: {
  readonly sent: Ref.Ref<boolean>;
  readonly failure: F;
  readonly cause?: unknown;
}): Effect.Effect<never, F | CustomerWriteUnconfirmed> =>
  Ref.get(sent).pipe(
    Effect.filterOrFail(
      (wasSent) => !wasSent,
      () => new CustomerWriteUnconfirmed({ cause })
    ),
    Effect.andThen(Effect.fail(failure))
  );

/**
 * The handlers (`Effect.catchTags`) of a write's answers that don't say
 * whether it was applied: `settle` reads the server state to find out. The
 * Workspace also answers "unavailable" when a step after the write failed.
 */
export const whenUnclear = <A, E, R>(
  settle: (cause: unknown) => Effect.Effect<A, E, R>
) => ({
  CustomerServiceUnavailable: settle,
  CustomerWriteUnconfirmed: settle,
});

/** A write had no clear answer, and the server doesn't hold the change. */
export class CustomerChangeNotSaved extends Data.TaggedError(
  "CustomerChangeNotSaved"
) {}

/** A write had no clear answer, and the check couldn't tell either. */
export class CustomerChangeUnknown extends Data.TaggedError(
  "CustomerChangeUnknown"
)<{ readonly cause?: unknown }> {}

/**
 * Settles a write's unclear answer by `saved`, which reads whether the server
 * holds the change now, or none when what it reads can't tell: the write then
 * succeeds, fails as not saved, or stays unknown. Read beside the atom on
 * screen, so a failed check takes nothing away from it.
 */
export const settleChange = <E2, R2>(
  saved: Effect.Effect<Option.Option<boolean>, E2, R2>
) =>
  whenUnclear((cause) =>
    saved.pipe(
      Effect.orElseSucceed(() => Option.none<boolean>()),
      Effect.flatMap(
        (
          held
        ): Effect.Effect<
          void,
          CustomerChangeNotSaved | CustomerChangeUnknown
        > => {
          if (Option.isNone(held))
            return Effect.fail(new CustomerChangeUnknown({ cause }));
          return held.value
            ? Effect.void
            : Effect.fail(new CustomerChangeNotSaved());
        }
      )
    )
  );

/**
 * Runs `then` once the server may hold a new state: after success and after
 * an unconfirmed write. A refused write changed nothing and runs nothing.
 */
export const whenWriteMayHaveApplied =
  <R2>(then: Effect.Effect<void, never, R2>) =>
  <A, E, R>(write: Effect.Effect<A, E, R>) =>
    Effect.onExit(write, (exit) =>
      writeMayHaveApplied(exit) ? then : Effect.void
    );

/**
 * Refreshes the atoms a write changes once the server may hold a new state
 * ({@link whenWriteMayHaveApplied}), so the screen shows what was really
 * saved.
 */
export const refreshAfterWrite = (
  get: Atom.FnContext,
  // biome-ignore lint/suspicious/noExplicitAny: any atom's value type
  atoms: ReadonlyArray<Atom.Atom<any>>
) =>
  whenWriteMayHaveApplied(
    Effect.sync(() => {
      for (const atom of atoms) get.refresh(atom);
    })
  );

const writeMayHaveApplied = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.match(exit, {
    onSuccess: () => true,
    onFailure: (cause) =>
      Option.exists(Cause.findErrorOption(cause), (error) =>
        Predicate.isTagged(error, "CustomerWriteUnconfirmed")
      ),
  });
