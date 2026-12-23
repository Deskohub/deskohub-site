import {
  customerLifecycle,
  customerProvisioningIds,
  type DotyposConditionalWriteFailure,
  type DotyposCustomer,
  type DotyposCustomerId,
  type DotyposCustomerProfile,
  type DotyposCustomerWriteRecord,
  DotyposService,
  type FindCustomerResult,
  hasCustomerProvisioningMarker,
} from "@deskohub/dotypos";
import type {
  CustomerProfile,
  CustomerProfileSave,
} from "@deskohub/workspace-customer-api";
import { Context, Data, Effect, Layer, Option, Schedule } from "effect";
import { WorkspaceDotyposLayer } from "../../../shared/backend/config/dotypos.config";
import { MissingDotyposId } from "../../../shared/backend/missing-dotypos-id";
import type { PendingProvisioning } from "./customer-account-link.repository";

/** A profile update or reactivation addressed a Dotypos customer that does not exist. */
class DotyposCustomerMissing extends Data.TaggedError(
  "DotyposCustomerMissing"
)<{
  readonly customerId: DotyposCustomerId;
}> {}

class CustomerCreationRefused extends Data.TaggedError(
  "CustomerCreationRefused"
) {}
class CustomerProvisioningUnresolved extends Data.TaggedError(
  "CustomerProvisioningUnresolved"
) {}

export type DotyposCustomerError =
  | CustomerProvisioningUnresolved
  | CustomerCreationRefused
  | DotyposConditionalWriteFailure
  | MissingDotyposId
  | DotyposCustomerMissing;

/**
 * Closed classification of the exact-email Dotypos candidates for a verified
 * login email. Provider customer shapes never escape the adapter.
 */
export type ExactEmailCustomerMatch =
  | { readonly kind: "not-found" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unusable" }
  | {
      readonly kind: "matched";
      readonly state: "active" | "expired";
      readonly customerId: DotyposCustomerId;
      readonly provisioningIds?: readonly string[];
    };

/**
 * Adapter-internal classification that retains the decoded provider row for
 * the matched candidate so callers inside the adapter can map it without a
 * second provider read.
 */
type ExactEmailCustomerRowMatch =
  | { readonly kind: "not-found" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unusable" }
  | {
      readonly kind: "matched";
      readonly state: "active" | "expired";
      readonly customerId: DotyposCustomerId;
      readonly customer: DotyposCustomer;
    };

/**
 * The provider's create response, closed as the created link id plus the
 * app-level profile mapped from that same decoded response.
 */
type CreatedCustomerProfile = {
  readonly customerId: DotyposCustomerId;
  readonly profile: CustomerProfile;
};

const provisioningEvidence = (customer: DotyposCustomer) => {
  const provisioningIds = customerProvisioningIds(customer);
  return provisioningIds.length ? { provisioningIds } : {};
};

const nonEmpty = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

const billingAddressFields = [
  "addressLine1",
  "addressLine2",
  "city",
  "zip",
  "country",
] as const;

const businessBillingFields = ["companyName", "companyId", "vatId"] as const;

type BillingInput = CustomerProfileSave["billing"];

type StoredBilling = NonNullable<CustomerProfile["billing"]>;

const businessBillingOf = (billing: BillingInput) =>
  billing?.kind === "business" ? billing : undefined;

/**
 * Dotypos clears an optional text field only when it receives an empty
 * string, so every billing text field carries an explicit value.
 */
const toProviderAddress = (billing: BillingInput) => ({
  addressLine1: billing?.addressLine1 ?? "",
  addressLine2: billing?.addressLine2 ?? "",
  city: billing?.city ?? "",
  zip: billing?.zip ?? "",
  country: billing?.country ?? "",
});

const toProviderBusiness = (billing: BillingInput) => {
  const business = businessBillingOf(billing);
  return {
    companyName: business?.companyName ?? "",
    companyId: business?.companyId ?? "",
    vatId: business?.vatId ?? "",
  };
};

const toCustomerBilling = (
  customer: DotyposCustomerWriteRecord
): StoredBilling | null => {
  const billing = {
    addressLine1: nonEmpty(customer.addressLine1),
    addressLine2: nonEmpty(customer.addressLine2),
    city: nonEmpty(customer.city),
    zip: nonEmpty(customer.zip),
    country: nonEmpty(customer.country),
    companyName: nonEmpty(customer.companyName),
    companyId: nonEmpty(customer.companyId),
    vatId: nonEmpty(customer.vatId),
  };
  const isBusiness = businessBillingFields.some(
    (field) => billing[field] !== null
  );
  const hasAddress = billingAddressFields.some(
    (field) => billing[field] !== null
  );
  if (!(isBusiness || hasAddress)) return null;
  return { kind: isBusiness ? "business" : "personal", ...billing };
};

const toCustomerProfile = (
  customer: DotyposCustomerWriteRecord
): CustomerProfile => ({
  firstName: nonEmpty(customer.firstName) ?? "",
  lastName: nonEmpty(customer.lastName),
  phone: nonEmpty(customer.phone),
  billing: toCustomerBilling(customer),
});

/**
 * The provider profile write, with every editable field explicit: optional
 * fields the user cleared send the provider's clearing value instead of being
 * omitted, which would leave the previous provider state in place. The
 * contract decodes any nonblank phone to a phone number, so a blank phone
 * here is the customer's explicit clearing.
 */
const toProviderProfile = (
  input: CustomerProfileSave
): DotyposCustomerProfile => ({
  firstName: input.firstName,
  lastName: input.lastName ?? "",
  phone: input.phone ?? "",
  ...toProviderAddress(input.billing),
  ...toProviderBusiness(input.billing),
});

const toCustomerDetails = (input: {
  readonly email: string;
  readonly profile: CustomerProfileSave;
}) => ({
  firstName: input.profile.firstName,
  lastName: input.profile.lastName ?? "",
  email: input.email,
  phone: input.profile.phone || undefined,
  ...toProviderAddress(input.profile.billing),
  ...toProviderBusiness(input.profile.billing),
});

/**
 * Refreshes an account write once after a genuine version conflict: each
 * attempt calls the package write afresh, which rereads the ETag and sends
 * the write again. The customer's own profile and lifecycle writes win over a
 * concurrent change, which is the account's policy, not the package default.
 * An uncertain write is never retried, because it may already have landed.
 */
const refreshOnceOnVersionConflict = <A>(
  write: () => Effect.Effect<A, DotyposConditionalWriteFailure>
) =>
  Effect.suspend(write).pipe(
    Effect.retry({
      schedule: Schedule.recurs(1),
      while: (failure) => failure._tag === "DotyposVersionConflict",
    })
  );

interface ICustomerDotyposAdapter {
  /**
   * `pendingCustomerId` is the customer an unfinished reactivation reserved;
   * among the exact-email matches it wins over a current one.
   */
  readonly classifyExactEmailCustomers: (
    email: string,
    pendingCustomerId?: DotyposCustomerId | null
  ) => Effect.Effect<ExactEmailCustomerMatch, DotyposCustomerError>;
  readonly readCustomerProfile: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<CustomerProfile | null, DotyposCustomerError>;
  readonly createCustomerProfile: (
    input: {
      readonly email: string;
      readonly profile: CustomerProfileSave;
    },
    provisioningId: string
  ) => Effect.Effect<CreatedCustomerProfile, DotyposCustomerError>;
  readonly deletionTarget: (
    email: string,
    intent: PendingProvisioning
  ) => Effect.Effect<
    { readonly customerId: DotyposCustomerId; readonly active: boolean },
    DotyposCustomerError
  >;
  readonly updateCustomerProfile: (
    customerId: DotyposCustomerId,
    profile: CustomerProfileSave
  ) => Effect.Effect<void, DotyposCustomerError>;
  /** None means the Dotypos customer is already missing. */
  readonly expireCustomer: (
    customerId: DotyposCustomerId
  ) => Effect.Effect<Option.Option<DotyposCustomer>, DotyposCustomerError>;
  readonly reactivateCustomer: (
    customerId: DotyposCustomerId,
    provisioningId: string
  ) => Effect.Effect<void, DotyposCustomerError>;
}

export class CustomerDotyposAdapter extends Context.Service<
  CustomerDotyposAdapter,
  ICustomerDotyposAdapter
>()("@deskohub-workspace/account/CustomerDotyposAdapter") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const dotypos = yield* DotyposService;

      const readCustomer = (customerId: DotyposCustomerId) =>
        dotypos.getCustomer(customerId).pipe(Effect.map(Option.getOrNull));

      const classifyExactEmailCustomers = Effect.fn(
        "CustomerDotyposAdapter.classifyExactEmailCustomers"
      )((email: string, pendingCustomerId?: DotyposCustomerId | null) =>
        Effect.map(
          findExactEmailCustomer(email),
          (result): ExactEmailCustomerMatch => {
            const pending = result.matches.find(
              ({ id, deleted }) => id === pendingCustomerId && !deleted
            );
            const found = classifyExactEmailResult(result);
            // An unfinished reactivation gives way to a current customer: a
            // second one would make every later lookup ambiguous.
            const match =
              pending &&
              (!isExpired(pending) ||
                (found.kind === "matched" && found.state === "expired"))
                ? classifyCustomer(pending)
                : found;
            return match.kind === "matched"
              ? {
                  kind: "matched",
                  state: match.state,
                  customerId: match.customerId,
                  ...provisioningEvidence(match.customer),
                }
              : match;
          }
        )
      );

      const readCustomerProfile = Effect.fn(
        "CustomerDotyposAdapter.readCustomerProfile"
      )((customerId: DotyposCustomerId) =>
        Effect.map(readCustomer(customerId), (customer) =>
          customer && !customer.deleted ? toCustomerProfile(customer) : null
        )
      );

      const createCustomerProfile = Effect.fn(
        "CustomerDotyposAdapter.createCustomerProfile"
      )(function* (
        input: {
          readonly email: string;
          readonly profile: CustomerProfileSave;
        },
        provisioningId: string
      ) {
        const customer = yield* dotypos
          .createCustomer(toCustomerDetails(input), provisioningId)
          .pipe(
            Effect.mapError((failure) =>
              // An empty success array also lacks an ID and may hide a
              // committed POST. Only clear intent on definitive refusal.
              failure._tag === "DotyposRejected" ||
              (failure._tag === "DotyposUnavailable" &&
                failure.reason !== "empty-response")
                ? new CustomerCreationRefused()
                : failure
            )
          );
        if (customer.id) {
          return {
            customerId: customer.id,
            profile: toCustomerProfile(customer),
          };
        }

        const reread = yield* Effect.map(
          findExactEmailCustomer(input.email),
          classifyExactEmailResult
        );
        if (
          reread.kind === "matched" &&
          reread.state === "active" &&
          hasCustomerProvisioningMarker(reread.customer, provisioningId)
        ) {
          return {
            customerId: reread.customerId,
            profile: toCustomerProfile(reread.customer),
          };
        }

        return yield* new MissingDotyposId({
          entity: "customer",
          message: "Dotypos returned a created customer without an id.",
        });
      });

      const findExactEmailCustomer = (email: string) =>
        dotypos.findCustomer(
          { firstName: "", email },
          { lookupFields: ["email"] }
        );

      const classifyExactEmailResult = (
        result: FindCustomerResult
      ): ExactEmailCustomerRowMatch => {
        if (result._tag === "NotFound") return { kind: "not-found" };
        if (result._tag === "Ambiguous") return { kind: "ambiguous" };
        if (result._tag === "Deleted") return { kind: "unusable" };

        return classifyCustomer(result.customer);
      };

      const isExpired = (customer: DotyposCustomer) =>
        customerLifecycle(customer, new Date()) === "expired";

      const classifyCustomer = (customer: DotyposCustomer) =>
        ({
          kind: "matched",
          state: isExpired(customer) ? "expired" : "active",
          customerId: customer.id,
          customer,
        }) as const;

      /** A customer that must exist; a missing one fails DotyposCustomerMissing. */
      const requireExisting =
        (customerId: DotyposCustomerId) =>
        (customer: Option.Option<DotyposCustomer>) =>
          Option.isSome(customer)
            ? Effect.void
            : Effect.fail(new DotyposCustomerMissing({ customerId }));

      const updateCustomerProfile = Effect.fn(
        "CustomerDotyposAdapter.updateCustomerProfile"
      )((customerId: DotyposCustomerId, profile: CustomerProfileSave) =>
        refreshOnceOnVersionConflict(() =>
          dotypos.updateCustomerProfile(customerId, toProviderProfile(profile))
        ).pipe(Effect.flatMap(requireExisting(customerId)))
      );

      const expireCustomer = Effect.fn("CustomerDotyposAdapter.expireCustomer")(
        (customerId: DotyposCustomerId, policy?: "confirm-expired") =>
          refreshOnceOnVersionConflict(() =>
            dotypos.expireCustomer(customerId, policy)
          ).pipe(
            Effect.tap((result) =>
              Option.isSome(result) &&
              (result.value.id !== customerId ||
                customerLifecycle(result.value, new Date()) === "active")
                ? Effect.fail(new CustomerProvisioningUnresolved())
                : Effect.void
            )
          )
      );

      const reactivateCustomer = Effect.fn(
        "CustomerDotyposAdapter.reactivateCustomer"
      )(function* (customerId: DotyposCustomerId, provisioningId: string) {
        const result = yield* refreshOnceOnVersionConflict(() =>
          dotypos.reactivateCustomer(customerId, provisioningId)
        );
        if (Option.isNone(result))
          return yield* new DotyposCustomerMissing({ customerId });
        const customer = result.value;
        if (
          customer.id !== customerId ||
          customer.deleted ||
          customer.expireDate != null ||
          !hasCustomerProvisioningMarker(customer, provisioningId)
        ) {
          return yield* new CustomerProvisioningUnresolved();
        }
      });

      // Email only narrows the search after a lost POST. The write's unique
      // marker proves attribution, even when other customers share the email.
      const deletionTarget = Effect.fn("CustomerDotyposAdapter.deletionTarget")(
        function* (email: string, intent: PendingProvisioning) {
          let customer: DotyposCustomer | null;
          if (intent.customerId) {
            customer = yield* readCustomer(intent.customerId);
            if (!customer)
              return { customerId: intent.customerId, active: false };
            if (customer.id !== intent.customerId)
              return yield* new CustomerProvisioningUnresolved();
            // The read can lag a committed activation, or precede a late one.
            // Reassert only an existing expiry under If-Match before releasing
            // this reservation. A concurrent activation requires reconciliation.
            if (isExpired(customer)) {
              yield* expireCustomer(intent.customerId, "confirm-expired");
              return { customerId: intent.customerId, active: false };
            }
          } else {
            const result = yield* findExactEmailCustomer(email);
            const matches = result.matches.filter((row) =>
              hasCustomerProvisioningMarker(row, intent.id)
            );
            if (matches.length !== 1 || !matches[0])
              return yield* new CustomerProvisioningUnresolved();
            customer = matches[0];
          }
          const active = customerLifecycle(customer, new Date()) === "active";
          if (active && !hasCustomerProvisioningMarker(customer, intent.id)) {
            return yield* new CustomerProvisioningUnresolved();
          }
          return { customerId: customer.id, active };
        }
      );

      return {
        deletionTarget,
        classifyExactEmailCustomers,
        createCustomerProfile,
        expireCustomer,
        readCustomerProfile,
        reactivateCustomer,
        updateCustomerProfile,
      } satisfies ICustomerDotyposAdapter;
    })
  );

  /** The adapter over the Workspace's Dotypos connection. */
  static Live = this.Default.pipe(Layer.provide(WorkspaceDotyposLayer));
}
