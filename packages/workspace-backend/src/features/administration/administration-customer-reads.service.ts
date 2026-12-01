import { Context, Effect, Layer } from "effect";
import { makeAdministrationCustomerReads } from "./administration-customer-reads";
import { makeAdministrationReadCore } from "./administration-read-core";
import { AdministrationCustomerDirectory } from "./customer-directory.service";

type IAdministrationCustomerReads = Effect.Success<
  ReturnType<typeof makeAdministrationCustomerReads>
>;

/**
 * What administration reads about customers: the customer list and export,
 * and one customer's reservations and activity, over Postgres and Dotypos.
 */
export class AdministrationCustomerReads extends Context.Service<
  AdministrationCustomerReads,
  IAdministrationCustomerReads
>()("@deskohub-workspace/administration/AdministrationCustomerReads") {
  static Default = Layer.effect(
    this,
    Effect.flatMap(makeAdministrationReadCore, makeAdministrationCustomerReads)
  ).pipe(
    // The directory has one implementation: tests substitute `DotyposService` beneath it.
    Layer.provideMerge(AdministrationCustomerDirectory.Default)
  );
}
