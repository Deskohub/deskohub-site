import { DotyposService } from "@deskohub/dotypos";
import { Context, Effect, Layer } from "effect";
import { WorkspaceCheckoutAccessCodeService } from "../../checkout/backend/access-code.service";
import {
  type IReservationAccessService,
  makeReservationAccessReader,
} from "./reservation-access-reader";
import { ReservationAuthorizationService } from "./reservation-authorization.service";
import { WorkspaceReservationRepository } from "./workspace-reservation.repository";

const implementation = Effect.gen(function* () {
  const { findById, isWithdrawn } = yield* WorkspaceReservationRepository;
  const authorization = yield* ReservationAuthorizationService;
  const dotypos = yield* DotyposService;
  const accessCodes = yield* WorkspaceCheckoutAccessCodeService;
  return makeReservationAccessReader({
    findById,
    isWithdrawn,
    authorizeViewer: (input) =>
      authorization.authorizeViewer({
        ...input,
        permission: "view-access-code",
      }),
    dotypos,
    accessCodes,
  });
});

/** Today's door codes, shown to whom the reservation authorization lets see them. */
export class ReservationAccessService extends Context.Service<
  ReservationAccessService,
  IReservationAccessService
>()("@deskohub-workspace/reservation/ReservationAccessService") {
  static Default = Layer.effect(this, implementation);
}
