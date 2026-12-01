import { DotyposService } from "@deskohub/dotypos";
import {
  type IReservationAccessService,
  makeReservationAccessReader,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-reader";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Context, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { ReservationAuthorizationService } from "./reservation-authorization.service";

export type {
  IReservationAccessService,
  ReservationAccessViewModel,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-reader";

const implementation = Effect.gen(function* () {
  const { findById } = yield* WorkspaceReservationRepository;
  const authorization = yield* ReservationAuthorizationService;
  const dotypos = yield* DotyposService;
  const accessCodes = yield* WorkspaceCheckoutAccessCodeService;
  return makeReservationAccessReader({
    findById,
    authorizeViewer: (input) =>
      authorization.authorizeViewer({
        ...input,
        permission: "view-access-code",
      }),
    dotypos,
    accessCodes,
  });
});

export class ReservationAccessService extends Context.Service<
  ReservationAccessService,
  IReservationAccessService
>()("@deskohub-workspace/reservation/ReservationAccessService") {
  static Default = Layer.effect(this, implementation);

  /**
   * The service deciding who may see a code through `authorization`, such as
   * one reading the customer API's session.
   */
  static withAuthorization = <E, R>(
    authorization: Layer.Layer<ReservationAuthorizationService, E, R>
  ) =>
    this.Default.pipe(
      Layer.provide(WorkspaceReservationRepository.Default),
      Layer.provide(authorization),
      Layer.provide(WorkspaceDatabase.Default),
      Layer.provide(WorkspaceDotyposLayer),
      Layer.provide(WorkspaceCheckoutAccessCodeService.Live)
    );

  static Live = this.withAuthorization(ReservationAuthorizationService.Live);
}
