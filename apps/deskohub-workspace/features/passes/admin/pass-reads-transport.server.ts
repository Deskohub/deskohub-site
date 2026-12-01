import "server-only";

import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { readAdminPassView } from "@deskohub/workspace-backend/features/passes/admin/pass-detail-view";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { AdminPassListInput } from "@deskohub/workspace-domain/features/passes/admin/pass-list-contract";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AdministrationCustomerDirectory } from "@/features/administration/customer-directory.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { withAdministrationTransport } from "@/shared/rpc/administration-transport.server";
import {
  listAdminPasses,
  type ReservationPassLink,
  readAdminCustomerPasses,
  readReservationPassLinks,
} from "./pass-reads";

const passReadsLayer = () =>
  Layer.mergeAll(
    WorkspaceDatabase.Default,
    AdministrationCustomerDirectory.Live
  );

/** One page of the pass list, filtered and searched as the administrator asked. */
export const listAdministrationPasses = (
  locale: SupportedLocale,
  input: AdminPassListInput
) =>
  withAdministrationTransport(
    locale,
    listAdminPasses(input).pipe(Effect.provide(passReadsLayer())),
    (client) => client.listAdministrationPasses(input)
  );

/** One pass with its history and desk names; none when no pass has that ID. */
export const readAdministrationPass = (
  locale: SupportedLocale,
  passId: OrderId
) =>
  withAdministrationTransport(
    locale,
    readAdminPassView(passId).pipe(
      Effect.provide(Layer.merge(passReadsLayer(), WorkspaceDotyposLayer))
    ),
    (client) =>
      client
        .getAdministrationPass({ passId })
        .pipe(
          Effect.map((lookup) =>
            lookup.kind === "found" ? Option.some(lookup.pass) : Option.none()
          )
        )
  );

/** The passes a customer holds or bought for others, and what they spent. */
export const readAdministrationCustomerPasses = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    readAdminCustomerPasses(customerId).pipe(Effect.provide(passReadsLayer())),
    (client) => client.listAdministrationCustomerPasses({ customerId })
  );

/** The pass behind each reservation that was booked on one. */
export const readAdministrationReservationPassLinks = (
  locale: SupportedLocale,
  reservationIds: readonly WorkspaceReservationId[]
) =>
  withAdministrationTransport(
    locale,
    readReservationPassLinks(reservationIds).pipe(
      Effect.provide(WorkspaceDatabase.Default)
    ),
    (client) =>
      client
        .listAdministrationReservationPassLinks({ reservationIds })
        .pipe(
          Effect.map(
            (links) =>
              new Map<WorkspaceReservationId, ReservationPassLink>(
                links.map(({ reservationId, product, passId }) => [
                  reservationId,
                  { product, passId },
                ])
              )
          )
        )
  );
