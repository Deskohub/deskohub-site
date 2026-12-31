import type { DotyposCustomerId, DotyposService } from "@deskohub/dotypos";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDotyposLayer } from "../../shared/backend/config/dotypos.config";
import { inheritedProviderHost } from "../../shared/preview-host-configuration";
import {
  type AutomationCustomerContact,
  readAutomationCustomerContacts,
} from "./automation/backend/automation-customer-contacts";

/** Why an operation couldn't get the host's Dotypos. */
export type HostDotyposSetupFailure = Layer.Error<typeof WorkspaceDotyposLayer>;

/**
 * The host's Dotypos, to connect inside each operation that reads it, so an
 * operation that reads only the database needs no Dotypos settings. The
 * settings and preview markers are the host's own, captured here: an
 * installed preview can't become an ordinary host by the time it connects.
 */
export const hostDotypos: Effect.Effect<
  Layer.Layer<DotyposService, HostDotyposSetupFailure>
> = Effect.map(inheritedProviderHost, ({ configuration, providers }) =>
  WorkspaceDotyposLayer.pipe(
    Layer.provide(Layer.merge(configuration, Layer.succeedContext(providers)))
  )
);

/** Reads customers' current contacts; none when Dotypos can't be read. */
export type CustomerContactReader = (
  customers: readonly DotyposCustomerId[]
) => Effect.Effect<
  Option.Option<ReadonlyMap<DotyposCustomerId, AutomationCustomerContact>>
>;

/**
 * Contacts from the host's Dotypos, connected only when there are customers
 * to read. A host without a usable Dotypos has none, as when Dotypos is down.
 */
export const hostCustomerContacts: Effect.Effect<CustomerContactReader> =
  Effect.map(
    hostDotypos,
    (dotypos) => (customers) =>
      customers.length === 0
        ? Effect.succeedSome(
            new Map<DotyposCustomerId, AutomationCustomerContact>()
          )
        : readAutomationCustomerContacts(customers).pipe(
            Effect.provide(dotypos),
            Effect.catch((cause) =>
              Effect.logWarning("Customer contacts have no Dotypos to read", {
                failure: cause._tag,
              }).pipe(Effect.as(Option.none()))
            )
          )
  );
