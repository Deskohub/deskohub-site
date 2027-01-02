import type {
  CustomerBookingQuote,
  CustomerCheckout,
  CustomerCheckoutPeople,
  CustomerLocale,
  CustomerOffering,
  CustomerPaymentRetryDetails,
} from "@deskohub/workspace-customer-api";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  Data,
  Duration,
  Effect,
  FiberSet,
  type Layer,
  Option,
  Queue,
  Ref,
  Stream,
} from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useMemo, useRef } from "react";
import { reservationHistoryAtom } from "../../account/reservations/reservations-list-state";
import {
  type CustomerDataServices,
  customerDataRuntime,
} from "../../customer-api/customer-data-runtime";
import { WorkspaceClock } from "../../customer-api/workspace-clock";
import { heldPassesAtom } from "../../passes/pass-reads";
import { BookingIds } from "../booking-ids.service";
import {
  type BookingServices,
  bookingServicesLayer,
} from "../data/booking-services-layer";
import { RememberedReferralCode } from "../remembered-referral.service";
import {
  type BookingSelection,
  isEntryPassBooking,
} from "../selection/booking-selection";
import {
  type CoworkDayHours,
  type CoworkOvernightStay,
  coworkDayHours,
  coworkOvernightStay,
} from "../selection/cowork-selection";
import { isSideEffect, runCheckoutCommand } from "./checkout-commands";
import {
  resumeReview,
  startCheckout,
  startPaymentRetry,
  step,
} from "./checkout-machine";
import {
  CheckoutCommand,
  type CheckoutDetails,
  CheckoutEvent,
  CheckoutState,
  type OpenPaymentCommand,
  type ReviewState,
} from "./checkout-state";
import {
  markSent,
  markUnsent,
  orderSentElsewhere,
  sentCheckoutsAtom,
} from "./sent-checkouts";

/**
 * What the checkout screen starts from: a new booking a family screen
 * quoted, or an order to pay again that the booking ticket asked for.
 */
export type CheckoutRequest = BookingRequest | PaymentRetryRequest;

/**
 * What a family screen hands the checkout screen: the selection it quoted
 * and the quote's advertised price token.
 */
export interface BookingRequest {
  readonly _tag: "Booking";
  readonly locale: CustomerLocale;
  readonly selection: BookingSelection;
  readonly advertisedPriceToken: string;
  /**
   * The same quote's price, which the booking bar shows until checkout holds
   * the order: its lines and the price without the sale.
   */
  readonly quote: Pick<CustomerBookingQuote, "summary" | "regularPrice"> & {
    readonly websiteSelectionPath: string | undefined;
  };
  /** Meeting room only. */
  readonly earlySetup?: boolean;
  /** Office and Team Table: who is coming, one seat each. */
  readonly people?: CustomerCheckoutPeople;
  /** Cowork only: structured day-stay hours from the catalog. */
  readonly dayHours?: CoworkDayHours;
  /**
   * Overnight cowork only: the stay's times from the catalog, which
   * the booking bar shows.
   */
  readonly overnightStay?: CoworkOvernightStay;
  /** The review this booking was left at, to go on from (`heldReviewAtom`). */
  readonly resume?: ReviewState;
}

/**
 * An order whose payment failed, was cancelled or expired, with the
 * checkout the server handed back for paying it again (`retryPayment`).
 */
export interface PaymentRetryRequest {
  readonly _tag: "PaymentRetry";
  readonly locale: CustomerLocale;
  /** The order's booked selection. */
  readonly selection: BookingSelection;
  readonly earlySetup?: boolean;
  readonly checkout: CustomerCheckout;
  /** Who the order is for and its invoice, as the server kept them. */
  readonly details: CustomerPaymentRetryDetails;
  /** What the order cost before, which a changed price is shown against. */
  readonly previousTotal: CustomerCheckout["summary"]["total"];
}

/**
 * The overnight stay's times the checkout shows: a new booking's own, or,
 * for an order paid again, which carries none, the catalog's while it has
 * loaded.
 */
export const checkoutOvernightStay = (
  request: CheckoutRequest,
  offerings: Option.Option<ReadonlyArray<CustomerOffering>>
): CoworkOvernightStay | undefined => {
  if (request._tag === "Booking") return request.overnightStay;
  const { selection } = request;
  if (selection.family !== "cowork" || selection.tier === undefined) {
    return undefined;
  }
  const { tier } = selection;
  return offerings.pipe(
    Option.flatMap((list) => coworkOvernightStay(list, tier)),
    Option.getOrUndefined
  );
};

/**
 * Structured cowork day hours the checkout shows: a new booking's own, or,
 * for an order paid again, the catalog's while it has loaded.
 */
export const checkoutDayHours = (
  request: CheckoutRequest,
  offerings: Option.Option<ReadonlyArray<CustomerOffering>>
): CoworkDayHours | undefined => {
  if (request._tag === "Booking") return request.dayHours;
  const { selection } = request;
  if (selection.family !== "cowork" || selection.tier === undefined) {
    return undefined;
  }
  const { tier } = selection;
  return offerings.pipe(
    Option.flatMap((list) => Option.fromNullishOr(coworkDayHours(list, tier))),
    Option.getOrUndefined
  );
};

/**
 * The checkout the customer is about to start. A family screen sets it and
 * then opens `/book/checkout`; the checkout screen reads it and, finding
 * none (such as after a web reload), returns to `/book`.
 */
export const checkoutRequestAtom = Atom.keepAlive(
  Atom.make<Option.Option<CheckoutRequest>>(Option.none())
);

/** A held booking the customer left unpaid at its review. */
interface HeldReview {
  readonly request: BookingRequest;
  readonly review: ReviewState;
}

/**
 * The last held booking this app can still pay, kept in memory only: its
 * signed checkout is what allows paying it. A write under way or sent for
 * payment takes it away, so a booking that may be paying is never offered
 * for payment again from here.
 */
export const heldReviewAtom = Atom.keepAlive(
  Atom.make<Option.Option<HeldReview>>(Option.none())
);

/** `held` once the order's payment may be under way. */
const withoutOrder =
  (orderId: string | undefined) =>
  (held: Option.Option<HeldReview>): Option.Option<HeldReview> =>
    Option.filter(held, ({ review }) => review.checkout.orderId !== orderId);

/** `held` after the flow of `request` reached `state`. */
export const heldReviewAfter =
  (request: CheckoutRequest, state: CheckoutState) =>
  (held: Option.Option<HeldReview>): Option.Option<HeldReview> => {
    if (request._tag !== "Booking") return held;
    if (state._tag === "Review" && Option.isNone(state.pending)) {
      // The clock steps the flow every second; the same review stays as it is.
      return Option.exists(held, ({ review }) => review === state)
        ? held
        : Option.some({ request, review: state });
    }
    return withoutOrder(heldOrderOf(state))(held);
  };

/** The order a request goes on with; a new booking has none yet. */
const orderOfRequest = (request: CheckoutRequest): string | undefined =>
  request._tag === "PaymentRetry"
    ? request.checkout.orderId
    : request.resume?.checkout.orderId;

const heldOrderOf = (state: CheckoutState): string | undefined => {
  switch (state._tag) {
    case "Review":
      return state.checkout.orderId;
    case "Uncertain":
      return heldOrderOf(state.resume);
    case "Paying":
    case "Done":
      return state.orderId;
    default:
      return undefined;
  }
};

/** The customer's intents the checkout screen sends. */
export type CheckoutIntent = Extract<
  CheckoutEvent,
  {
    readonly _tag:
      | "CodeChanged"
      | "ApplyCode"
      | "ClearCode"
      | "AcceptPrice"
      | "ToggleConsent"
      | "SavedCardSelected"
      | "Pay"
      | "Retry"
      | "ReloadLegalDocuments";
  }
>;

/**
 * - `Starting`: reading the remembered referral code and the flow's ids.
 * - `Running`: the machine's state, and the Workspace's time as it reached
 *   it (epoch milliseconds), for the countdown.
 */
export type CheckoutFlowView =
  | { readonly _tag: "Starting" }
  | {
      readonly _tag: "Running";
      readonly state: CheckoutState;
      readonly now: number;
    };

/** One checkout flow, alive while the checkout screen is mounted. */
export interface CheckoutController {
  readonly view: CheckoutFlowView;
  readonly send: (intent: CheckoutIntent) => void;
  /** Submits the details form with a new checkout attempt id. */
  readonly continueWith: (details: CheckoutDetails) => void;
}

/** What the checkout screen tells its flow besides the request. */
export interface CheckoutFlowOptions {
  /**
   * Whether the checkout screen is in view, as last rendered. While it
   * isn't, the flow holds the payment page and opens it once the screen is
   * back (R8). Defaults to in view.
   */
  readonly focused?: boolean;
  /**
   * Whether the screen is in view right now, such as the navigation's
   * `isFocused`. The flow asks as the payment page would open, so a blur
   * not yet rendered still holds the page.
   */
  readonly isFocused?: () => boolean;
}

/**
 * Runs one checkout for `request`: steps the machine, runs its commands on
 * the account's data runtime, feeds their answers back, and ticks the hold
 * clock. Unmounting interrupts every command and the clock. Navigation stays
 * with the checkout screen, and so does the payment page: it opens only
 * while `focused`.
 */
export const useCheckoutFlow = (
  request: CheckoutRequest,
  { focused = true, isFocused }: CheckoutFlowOptions = {}
): CheckoutController => {
  // Later values reach the flow through the effects below.
  const initialFocus = useRef(focused);
  const liveFocus = useRef(isFocused);
  useEffect(() => {
    liveFocus.current = isFocused;
  }, [isFocused]);
  // One flow per request the screen holds: a new atom starts a new checkout.
  const atoms = useMemo(() => {
    const focus = Atom.make(initialFocus.current);
    const inViewNow = () => liveFocus.current?.() ?? true;
    return { focus, flow: checkoutFlowAtom(request, focus, inViewNow) };
  }, [request]);
  const setFocus = useAtomSet(atoms.focus);
  useEffect(() => setFocus(focused), [setFocus, focused]);
  // Gone, the screen is out of view, even before the flow's teardown: a
  // refocus still queued can't open the page.
  useEffect(() => () => setFocus(false), [setFocus]);
  return checkoutController(useAtomValue(atoms.flow));
};

/** What a running flow takes: an event for the machine, or the details form. */
export type CheckoutFlowInput = Data.TaggedEnum<{
  Event: { readonly event: CheckoutEvent };
  /** Becomes `Continue` with a new checkout attempt id. */
  ContinueWith: { readonly details: CheckoutDetails };
}>;
export const CheckoutFlowInput = Data.taggedEnum<CheckoutFlowInput>();

/** A started flow: the machine's latest state, the clock, and its input. */
export interface RunningCheckout {
  readonly state: CheckoutState;
  /** The Workspace's time as the flow reached it, in epoch milliseconds. */
  readonly now: number;
  readonly send: (input: CheckoutFlowInput) => void;
}

/** How often the hold clock ticks, for the countdown and the hold's expiry. */
export const holdClockInterval = Duration.seconds(1);

/**
 * One checkout flow on the account's data runtime, alive while mounted. Each
 * call makes a new flow. Its value is waiting until the remembered referral
 * code and the session id are read, then each state the flow reaches.
 * `focused` is whether the checkout screen is in view as last rendered, and
 * `isFocused` whether it is right now (see `leavesScreen`); the page opens
 * only when both say so. Without them the screen is always in view.
 */
export const checkoutFlowAtom = (
  request: CheckoutRequest,
  focused: Atom.Atom<boolean> = Atom.make(true),
  isFocused: () => boolean = () => true
) =>
  customerDataRuntime.atom((get) => {
    // Mounted for the flow's lifetime, so its current value is the screen's.
    get.mount(focused);
    get.mount(sentCheckoutsAtom);
    const id = Symbol("checkout flow");
    const sentElsewhere = (state: CheckoutState | undefined) =>
      Effect.sync(() =>
        orderSentElsewhere(get.registry.get(sentCheckoutsAtom), {
          id,
          request,
          orderId: state ? heldOrderOf(state) : orderOfRequest(request),
        })
      );
    return checkoutFlow(
      request,
      get(bookingServicesLayer),
      {
        current: () => get.registry.get(focused) && isFocused(),
        regained: get
          .stream(focused, { withoutInitialValue: true })
          .pipe(Stream.filter((inView) => inView)),
      },
      // Through the registry: the flow's end may run after its context's.
      // A registry disposed with the account (sign-out) throws instead;
      // nothing is left to refresh then.
      Effect.sync(() => {
        get.registry.refresh(reservationHistoryAtom);
        if (
          request._tag === "Booking" &&
          isEntryPassBooking(request.selection)
        ) {
          get.registry.refresh(heldPassesAtom(request.locale));
        }
      }).pipe(Effect.catchDefect(() => Effect.void)),
      (state) =>
        Effect.sync(() => {
          const { registry } = get;
          const orderId = heldOrderOf(state);
          if (orderId !== undefined) {
            registry.update(
              sentCheckoutsAtom,
              mayHaveSent(state)
                ? markSent({ orderId, request, sentBy: id })
                : markUnsent(orderId)
            );
          }
          registry.update(heldReviewAtom, heldReviewAfter(request, state));
        }).pipe(Effect.catchDefect(() => Effect.void)),
      {
        orderOf: sentElsewhere,
        changes: get.stream(sentCheckoutsAtom, { withoutInitialValue: true }),
      }
    );
  });

/** The screen's controller over a flow atom's value. */
export const checkoutController = (
  flow: AsyncResult.AsyncResult<RunningCheckout, unknown>
): CheckoutController =>
  Option.match(AsyncResult.value(flow), {
    onNone: () => startingController,
    onSome: ({ state, now, send }) => ({
      view: { _tag: "Running", state, now },
      send: (intent) => send(CheckoutFlowInput.Event({ event: intent })),
      continueWith: (details) =>
        send(CheckoutFlowInput.ContinueWith({ details })),
    }),
  });

/** Nothing to send to before the flow starts. */
const startingController: CheckoutController = {
  view: { _tag: "Starting" },
  send: () => undefined,
  continueWith: () => undefined,
};

type BookingLayer = Layer.Layer<BookingServices, never, CustomerDataServices>;

/** The checkout screen's focus, as the flow reads it. */
interface ScreenFocus {
  /** Whether the screen is in view right now. */
  readonly current: () => boolean;
  /** Each time the screen comes back into view. */
  readonly regained: Stream.Stream<boolean>;
}

/** The screen came back into view. */
interface Refocused {
  readonly _tag: "Refocused";
}
const refocused: Refocused = { _tag: "Refocused" };

/** A checkout was sent, maybe this flow's order by another flow. */
interface SentSomewhere {
  readonly _tag: "SentSomewhere";
}
const sentSomewhere: SentSomewhere = { _tag: "SentSomewhere" };

/** The orders other flows sent for payment (`sentCheckoutsAtom`). */
interface SentElsewhere {
  /** The order `state` (or the request itself) is for, once another flow sent it. */
  readonly orderOf: (
    state: CheckoutState | undefined
  ) => Effect.Effect<string | undefined>;
  readonly changes: Stream.Stream<unknown>;
}

/** Everything the flow steps on: the screen's input, its focus and other flows. */
type FlowInput = CheckoutFlowInput | Refocused | SentSomewhere;

/**
 * The flow as a stream of states. Its inputs (the screen's, its refocus, the
 * clock's and the commands' answers) queue up and step the machine one at a
 * time; each step's commands start in order, side effects first, and run
 * concurrently in the flow's own fiber set, so ending the stream
 * (unmounting) interrupts them and the clock with it. A payment page asked
 * for while the screen is out of view waits for it (see `leavesScreen`).
 * Each held booking runs `refreshReservations` once, so the
 * Reservations list shows it: on reaching `Done`, or as the flow ends if it
 * was left unpaid at its review or the payment page (see `awaitsPayment`).
 * An order another flow sent for payment is `Done` here: this flow starts,
 * or stops, at its status instead of a second Pay.
 */
const checkoutFlow = (
  request: CheckoutRequest,
  bookingLayer: BookingLayer,
  focus: ScreenFocus,
  refreshReservations: Effect.Effect<void>,
  /** Told each state before the commands it starts run. */
  reached: (state: CheckoutState) => Effect.Effect<void>,
  elsewhere: SentElsewhere
) =>
  Stream.unwrap(
    Effect.Do.pipe(
      Effect.bind("started", () =>
        elsewhere.orderOf(undefined).pipe(
          Effect.flatMap((orderId) =>
            orderId === undefined
              ? startFlow(request)
              : Effect.map(workspaceNow, (now) => alreadySent(orderId, now))
          ),
          Effect.provide(bookingLayer)
        )
      ),
      Effect.bind("inputs", () => Queue.unbounded<FlowInput>()),
      Effect.bind("commands", () => FiberSet.make<void>()),
      Effect.bind("held", () =>
        Ref.make<Option.Option<OpenPaymentCommand>>(Option.none())
      ),
      // Whether a held booking is still missing from the list.
      Effect.bind("owed", () => Ref.make(false)),
      Effect.tap(({ owed }) =>
        Effect.addFinalizer(() =>
          refreshReservations.pipe(Effect.when(Ref.get(owed)))
        )
      ),
      Effect.tap(({ inputs }) => tickHoldClock(inputs)),
      Effect.tap(({ inputs }) => followRefocus(inputs, focus.regained)),
      Effect.tap(({ inputs }) =>
        elsewhere.changes.pipe(
          Stream.runForEach(() => Queue.offer(inputs, sentSomewhere)),
          Effect.forkScoped
        )
      ),
      Effect.flatMap(({ started, inputs, commands, held, owed }) => {
        const send = (input: CheckoutFlowInput) =>
          void Queue.offerUnsafe(inputs, input);
        const run = (command: CheckoutCommand) =>
          FiberSet.run(
            commands,
            runCheckoutCommand(command).pipe(
              Effect.provide(bookingLayer),
              Effect.flatMap((answer) =>
                Effect.forEach(Option.toArray(answer), (event) =>
                  Queue.offer(inputs, CheckoutFlowInput.Event({ event }))
                )
              ),
              Effect.asVoid
            )
          );
        // Out of view, the payment page is held instead of opened (R8), so
        // it can't open over another tab. Focus is read as the page would
        // open, not from the queue, so a blur still queued counts.
        const launch = (command: CheckoutCommand) =>
          leavesScreen(command)
            ? Effect.suspend(() =>
                focus.current()
                  ? run(command)
                  : Ref.set(held, Option.some(command))
              )
            : run(command);
        // Back in view, the held page opens once, if the flow still waits
        // on that same page; a page the flow moved past is dropped. A
        // refocus releases it at once; every other input tries too, so a
        // blur the navigation took back before React rendered it opens the
        // page by the clock's next tick.
        const release = (view: FlowView) =>
          Effect.suspend(() =>
            focus.current()
              ? Ref.getAndSet(held, Option.none()).pipe(
                  Effect.flatMap((page) =>
                    Effect.forEach(
                      Option.toArray(
                        Option.filter(page, (opening) =>
                          stillOpening(view.state, opening)
                        )
                      ),
                      run,
                      { discard: true }
                    )
                  )
                )
              : Effect.void
          );
        // Done reads the list now; once a submit awaits payment, the list is
        // owed a read until then, which the flow's end pays if Done never
        // comes.
        // Checked as the input is taken, so of two flows that pay the same
        // order only the first sends it.
        const nextOf = (
          view: FlowView,
          input: CheckoutFlowInput | SentSomewhere
        ) =>
          Effect.flatMap(elsewhere.orderOf(view.state), (orderId) => {
            if (orderId !== undefined && view.state._tag !== "Done") {
              return Effect.map(workspaceNow, (now) =>
                alreadySent(orderId, now)
              );
            }
            return input._tag === "SentSomewhere"
              ? Effect.succeed({ view, commands: [] })
              : Effect.Do.pipe(
                  Effect.bind("event", () => eventOf(input)),
                  Effect.bind("now", () => workspaceNow),
                  Effect.map(({ event, now }) => {
                    const { state, commands } = step(view.state, event);
                    return { view: { state, now }, commands };
                  })
                );
          });
        const followBooking = (before: CheckoutState, after: CheckoutState) =>
          finishesBooking(before, after)
            ? Ref.set(owed, false).pipe(Effect.andThen(refreshReservations))
            : Ref.set(owed, true).pipe(
                Effect.when(Effect.succeed(awaitsPayment(after)))
              );
        const flow = Stream.fromQueue(inputs).pipe(
          Stream.mapAccumEffect(
            () => started.view,
            (view, input) =>
              input._tag === "Refocused"
                ? release(view).pipe(Effect.as([view, []] as const))
                : nextOf(view, input).pipe(
                    Effect.provide(bookingLayer),
                    Effect.tap(({ view: next }) => reached(next.state)),
                    Effect.tap(({ commands: next }) =>
                      Effect.forEach(inLaunchOrder(next), launch, {
                        discard: true,
                      })
                    ),
                    Effect.tap(({ view: next }) => release(next)),
                    Effect.tap(({ view: next }) =>
                      followBooking(view.state, next.state)
                    ),
                    Effect.map(({ view: next }) => [next, [next]] as const)
                  )
          ),
          Stream.prepend([started.view]),
          Stream.map((view): RunningCheckout => ({ ...view, send }))
        );
        // Their answers queue up for the stream.
        return Effect.as(
          Effect.forEach(started.commands, launch, { discard: true }),
          flow
        );
      })
    )
  );

interface FlowView {
  readonly state: CheckoutState;
  readonly now: number;
}

/**
 * The commands that leave the checkout screen: the payment page opens over
 * whatever the customer is looking at (on web it leaves the app for good).
 */
const leavesScreen = CheckoutCommand.$is("OpenPayment");

/**
 * Whether a step reaches `Done`, which every finished booking reaches once
 * (paid, returned from or dismissing the payment page, or a submit shown by
 * its status): the order is now on the account's reservations.
 */
const finishesBooking = (before: CheckoutState, after: CheckoutState) =>
  before._tag !== "Done" && after._tag === "Done";

/** Whether the server may have `state`'s submission, or its payment. */
const mayHaveSent = (state: CheckoutState): boolean => {
  switch (state._tag) {
    case "Review":
      return Option.exists(
        state.pending,
        CheckoutCommand.$is("SubmitCheckout")
      );
    case "Uncertain":
      return mayHaveSent(state.resume);
    case "Paying":
    case "Done":
      return true;
    default:
      return false;
  }
};

/** Another flow sent the order: its status screen shows what became of it. */
const alreadySent = (orderId: string, now: number): StartedFlow => ({
  view: { state: CheckoutState.Done({ orderId }), now },
  commands: [],
});

/**
 * Whether `state` holds a booking awaiting payment, which the customer may
 * leave before `Done`.
 */
const awaitsPayment = (state: CheckoutState) =>
  state._tag === "Review" || state._tag === "Paying";

/** Whether `state` is still waiting for `opening`'s payment page. */
const stillOpening = (state: CheckoutState, opening: OpenPaymentCommand) =>
  state._tag === "Paying" &&
  Option.exists(
    state.opening,
    (current) => current.operationId === opening.operationId
  );

type CheckoutStart = Parameters<typeof startCheckout>[0];

/** The request's first state: its details, or the review it goes on from. */
const startOf = (
  request: CheckoutRequest,
  input: Omit<CheckoutStart, "advertisedPriceToken" | "rememberedReferralCode">,
  rememberedReferralCode: CheckoutStart["rememberedReferralCode"]
) => {
  if (request._tag === "PaymentRetry") {
    return startPaymentRetry(
      {
        ...input,
        advertisedPriceToken: "",
        rememberedReferralCode: Option.none(),
      },
      request.checkout,
      request.details
    );
  }
  if (request.resume !== undefined) return resumeReview(request.resume);
  return {
    state: startCheckout({
      ...input,
      advertisedPriceToken: request.advertisedPriceToken,
      rememberedReferralCode,
    }),
    commands: [],
  };
};

/**
 * Makes the flow's session id and reads the remembered referral code, then
 * starts the request's checkout: a booking at its details, a payment retry
 * at its review (which loads the terms at once). A retry pays an order whose
 * price the server already set, so no referral code rides along.
 */
const startFlow = (request: CheckoutRequest) =>
  Effect.Do.pipe(
    Effect.bind("checkoutSessionId", () =>
      Effect.flatMap(Effect.service(BookingIds), (ids) => ids.checkoutSessionId)
    ),
    Effect.bind("rememberedReferralCode", () =>
      Effect.flatMap(
        Effect.service(RememberedReferralCode),
        (remembered) => remembered.get
      )
    ),
    Effect.bind("now", () => workspaceNow),
    Effect.map(
      ({ checkoutSessionId, rememberedReferralCode, now }): StartedFlow => {
        const input = {
          checkoutSessionId,
          locale: request.locale,
          selection: request.selection,
          ...(request.earlySetup === undefined
            ? {}
            : { earlySetup: request.earlySetup }),
          ...(request._tag === "Booking" && request.people !== undefined
            ? { people: request.people }
            : {}),
        };
        const started = startOf(request, input, rememberedReferralCode);
        return {
          view: { state: started.state, now },
          commands: started.commands,
        };
      }
    )
  );

interface StartedFlow {
  readonly view: FlowView;
  /** What the first state starts, such as a retry's terms. */
  readonly commands: ReadonlyArray<CheckoutCommand>;
}

/** The machine event an input stands for; a details form gets a new attempt id. */
const eventOf = (input: CheckoutFlowInput) =>
  CheckoutFlowInput.$match(input, {
    Event: ({ event }) => Effect.succeed(event),
    ContinueWith: ({ details }) =>
      Effect.flatMap(
        Effect.service(BookingIds),
        (ids) => ids.checkoutAttemptId
      ).pipe(
        Effect.map((checkoutAttemptId) =>
          CheckoutEvent.Continue({ checkoutAttemptId, details })
        )
      ),
  });

/** A step's commands with its side effects first (see `isSideEffect`). */
const inLaunchOrder = (commands: ReadonlyArray<CheckoutCommand>) => [
  ...commands.filter(isSideEffect),
  ...commands.filter((command) => !isSideEffect(command)),
];

/** Feeds each refocus into the flow's inputs for the flow's lifetime. */
const followRefocus = (
  inputs: Queue.Queue<FlowInput>,
  regained: Stream.Stream<boolean>
) =>
  regained.pipe(
    Stream.runForEach(() => Queue.offer(inputs, refocused)),
    Effect.forkScoped
  );

const workspaceNow = Effect.flatMap(
  Effect.service(WorkspaceClock),
  (clock) => clock.now
);

/** Ticks the hold clock into the flow's inputs for the flow's lifetime. */
const tickHoldClock = (inputs: Queue.Queue<FlowInput>) =>
  Stream.tick(holdClockInterval).pipe(
    Stream.mapEffect(() => workspaceNow),
    Stream.runForEach((now) =>
      Queue.offer(
        inputs,
        CheckoutFlowInput.Event({
          event: CheckoutEvent.HoldTimerElapsed({ now }),
        })
      )
    ),
    Effect.forkScoped
  );
