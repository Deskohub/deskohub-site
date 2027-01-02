import "server-only";

import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { readAdminPassWithActions } from "@deskohub/workspace-backend/features/passes/admin/pass-action-data";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { AdminPassListInput } from "@deskohub/workspace-domain/features/passes/admin/pass-list-contract";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { AdministrationCustomerDirectory } from "@/features/administration/customer-directory.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import {
  orWhenUnsupported,
  withAdministrationTransport,
} from "@/shared/rpc/administration-transport.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import { CoworkPassesReleaseGateForRun } from "../backend/cowork-passes-release-gate";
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

/** A backend older than the release check leaves pass views closed. */
export const readAdministrationPassAvailability = (
  client: WorkspaceRpcClient
) => client.administrationPassesOpen().pipe(orWhenUnsupported(false));

/** Reads one page of the pass list from the Workspace backend. */
export const listAdministrationPassesFromBackend = (
  client: WorkspaceRpcClient,
  input: AdminPassListInput
) => client.listAdministrationPasses(input);

/** Reads one pass from the Workspace backend. */
export const readAdministrationPassFromBackend = (
  client: WorkspaceRpcClient,
  passId: OrderId
) =>
  client
    .getAdministrationPass({ passId })
    .pipe(
      Effect.map((lookup) =>
        lookup.kind === "found" ? Option.some(lookup.pass) : Option.none()
      )
    );

/** Reads a customer's passes from the Workspace backend. */
export const readAdministrationCustomerPassesFromBackend = (
  client: WorkspaceRpcClient,
  customerId: DotyposCustomerId
) => client.listAdministrationCustomerPasses({ customerId });

/** Reads the passes behind reservations from the Workspace backend. */
export const readAdministrationReservationPassLinksFromBackend = (
  client: WorkspaceRpcClient,
  reservationIds: readonly WorkspaceReservationId[]
) =>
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
    );

/** One page of the pass list, filtered and searched as the administrator asked. */
export const listAdministrationPasses = (
  locale: SupportedLocale,
  input: AdminPassListInput
) =>
  withAdministrationTransport(
    locale,
    listAdminPasses(input).pipe(Effect.provide(passReadsLayer())),
    (client) => listAdministrationPassesFromBackend(client, input)
  );

/** One pass with its history, desk names and allowed changes; none when no pass has that ID. */
export const readAdministrationPass = (
  locale: SupportedLocale,
  passId: OrderId
) =>
  withAdministrationTransport(
    locale,
    readAdminPassWithActions(passId).pipe(
      Effect.provide(
        Layer.mergeAll(
          passReadsLayer(),
          WorkspaceDotyposLayer,
          CoworkPassesReleaseGateForRun
        )
      )
    ),
    (client) => readAdministrationPassFromBackend(client, passId)
  );

/** The passes a customer holds or bought for others, and what they spent. */
export const readAdministrationCustomerPasses = (
  locale: SupportedLocale,
  customerId: DotyposCustomerId
) =>
  withAdministrationTransport(
    locale,
    readAdminCustomerPasses(customerId).pipe(Effect.provide(passReadsLayer())),
    (client) => readAdministrationCustomerPassesFromBackend(client, customerId)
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
      readAdministrationReservationPassLinksFromBackend(client, reservationIds)
  );
