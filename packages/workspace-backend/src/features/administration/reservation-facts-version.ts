import { createHash } from "node:crypto";
import type {
  DotyposCustomer,
  DotyposReservationId,
  DotyposService,
} from "@deskohub/dotypos";
import type { AdministrationReservationPaymentFactsType } from "@deskohub/workspace-admin-api";
import { getAdministrationReservationProduct } from "@deskohub/workspace-domain/features/administration/reservation-product";
import type { StoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data, DateTime, Duration, Effect, Option } from "effect";
import type { WorkspaceDatabaseClient } from "../../db/database.service";
import { decodeBookedReservation } from "../reservation/backend/booked-reservation";
import { readReservationPaymentFacts } from "../reservation/backend/reservation-payment-facts";
import { nameAdministrationCustomer } from "./customer-identity";

/**
 * Stands for everything staff read before they cancel or restore a booking:
 * whose it is, what, when, and its money. The reservation's detail issues it,
 * and the change works it out again from what Dotypos and Workspace hold then,
 * so staff can't confirm a booking that moved or was paid since. Only a
 * digest leaves the server, so a request repeats no name.
 */
export const getReservationFactsVersion = ({
  customer,
  interval,
  now,
  paymentFacts: { amounts, funding, passEntry },
  reservationDetails,
}: {
  /** Null when Dotypos couldn't name them, which staff were shown too. */
  readonly customer: DotyposCustomer | null;
  /** The booked time, after any early setup; null when it can't be read. */
  readonly interval: {
    readonly startsAt: Temporal.Instant;
    readonly endsAt: Temporal.Instant;
  } | null;
  readonly now: Date;
  readonly paymentFacts: AdministrationReservationPaymentFactsType;
  readonly reservationDetails: StoredWorkspaceReservationDetails;
}) => {
  const product = getAdministrationReservationProduct(reservationDetails);
  const money = ({
    currency,
    exponent,
    value,
  }: (typeof amounts)[number]["paid"]) => [currency, exponent, value];
  return createHash("sha256")
    .update(
      JSON.stringify([
        customer && [
          customer.id,
          nameAdministrationCustomer(customer, now).displayName,
        ],
        [product.kind, product.kind === "cowork" ? product.tier : null],
        interval && [
          interval.startsAt.epochMilliseconds,
          interval.endsAt.epochMilliseconds,
        ],
        funding,
        passEntry,
        amounts.map(({ dropped, paid, returned, toReturn }) =>
          [paid, returned, toReturn, dropped].map(money)
        ),
      ])
    )
    .digest("base64url");
};

/** The booking or its money is no longer what staff confirmed. */
export class ConfirmedFactsChanged extends Data.TaggedError(
  "ConfirmedFactsChanged"
)<Record<never, never>> {}

/** A claim's transaction waits for the live read, so it never waits long. */
const liveReadTimeout = Duration.seconds(10);

/**
 * Reads the live booking and its money, and refuses them unless they are what
 * staff confirmed. Answers both, so the change can hold on to them.
 *
 * Every staff cancellation and restore runs it last, once it holds its locks
 * and before it commits or asks Dotypos for anything, so whatever changed
 * while it waited is refused and leaves nothing behind. Dotypos is then asked
 * to act only on the booking read here, so a booking moved during that last
 * request isn't acted on either; its claim ends as a failed cancellation.
 *
 * What the booking's version in Dotypos doesn't cover, the customer's name,
 * can still change during that last request itself. Dotypos has no way to make
 * a booking's write depend on its customer, so that can't be excluded.
 */
export const requireConfirmedFacts = Effect.fn("requireConfirmedFacts")(
  function* (
    db: WorkspaceDatabaseClient,
    dotypos: Pick<DotyposService["Service"], "getReservation">,
    {
      confirmedFactsVersion,
      dotyposReservationId,
      payment,
    }: {
      readonly confirmedFactsVersion: string;
      readonly dotyposReservationId: DotyposReservationId;
      readonly payment: Parameters<typeof readReservationPaymentFacts>[1] & {
        readonly reservation: {
          readonly reservationDetails: StoredWorkspaceReservationDetails;
        };
      };
    }
  ) {
    const { customer, reservation: booking } = yield* dotypos
      .getReservation(dotyposReservationId)
      .pipe(Effect.flatMap(Effect.fromOption), Effect.timeout(liveReadTimeout));
    const { reservationDetails } = payment.reservation;
    const paymentFacts = yield* readReservationPaymentFacts(db, payment);
    const current = getReservationFactsVersion({
      customer,
      interval: Option.getOrNull(
        decodeBookedReservation(booking, reservationDetails).interval
      ),
      now: yield* DateTime.nowAsDate,
      paymentFacts,
      reservationDetails,
    });
    if (current !== confirmedFactsVersion) {
      return yield* new ConfirmedFactsChanged();
    }
    return { amounts: paymentFacts.amounts, booking };
  }
);
