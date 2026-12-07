import type {
  DotyposCustomerId,
  DotyposDiscountGroup,
} from "@deskohub/dotypos";
import { type DotyposDiscountGroupId, DotyposService } from "@deskohub/dotypos";
import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceProductIdentity } from "@deskohub/workspace-domain/features/checkout/product-identity";
import { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import { Context, Data, Effect, Layer, Option } from "effect";
import { toDotyposDiscountBasisPoints } from "./dotypos-discount-percentage";
import { deriveOpaqueDiscountId } from "./opaque-discount-id";
import type { DiscountCandidate } from "./provider";

type CustomerDiscountProviderInput = {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly locale: SupportedLocale;
  readonly product: WorkspaceProductIdentity;
};

type CustomerDiscountLabel = (locale: SupportedLocale) => string;

export interface ICustomerDiscountProvider {
  readonly resolve: (
    input: CustomerDiscountProviderInput
  ) => Effect.Effect<readonly DiscountCandidate[], DiscountProviderError>;
}

class CustomerDiscountConfigurationError extends Data.TaggedError(
  "CustomerDiscountConfigurationError"
)<{
  readonly message: string;
  readonly discountGroupId: DotyposDiscountGroupId;
  readonly discountPercent: DotyposDiscountGroup["discountPercent"];
}> {}

export class CustomerDiscountProvider extends Context.Service<
  CustomerDiscountProvider,
  ICustomerDiscountProvider
>()("@deskohub-workspace/discounts/CustomerDiscountProvider") {
  static withLabels = (customerDiscountLabel: CustomerDiscountLabel) =>
    Layer.effect(
      CustomerDiscountProvider,
      Effect.gen(function* () {
        const dotypos = yield* DotyposService;

        const resolve = Effect.fn("CustomerDiscountProvider.resolve")(
          (input: CustomerDiscountProviderInput) =>
            Effect.succeed(input).pipe(
              Effect.bind("discountGroup", loadCustomerDiscountGroup),
              Effect.bind("candidate", (candidate) =>
                toCustomerDiscountCandidate(candidate, customerDiscountLabel)
              ),
              Effect.map(({ candidate }) => Option.toArray(candidate))
            )
        );

        const loadCustomerDiscountGroup = Effect.fn(
          "CustomerDiscountProvider.loadCustomerDiscountGroup"
        )((input: Pick<CustomerDiscountProviderInput, "dotyposCustomerId">) =>
          dotypos
            .getCustomerDiscountGroup({
              customerId: input.dotyposCustomerId,
            })
            .pipe(
              Effect.mapError(
                DiscountProviderError.fromCause({
                  reason: "provider_failure",
                  message: "The Dotypos customer discount could not be loaded.",
                })
              )
            )
        );

        return { resolve } satisfies ICustomerDiscountProvider;
      })
    );
}

const providerNamespace = "dotypos-customer-discount";

const toCustomerDiscountCandidate = (
  input: {
    readonly discountGroup:
      | {
          readonly discountGroupId: DotyposDiscountGroupId;
          readonly discountPercent: DotyposDiscountGroup["discountPercent"];
        }
      | undefined;
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly locale: SupportedLocale;
    readonly product: WorkspaceProductIdentity;
  },
  customerDiscountLabel: CustomerDiscountLabel
) => {
  if (!input.discountGroup) {
    return Effect.succeed(Option.none<DiscountCandidate>());
  }

  return Effect.succeed({ ...input, discountGroup: input.discountGroup }).pipe(
    Effect.bind("basisPoints", ({ discountGroup }) => {
      const basisPoints = toDotyposDiscountBasisPoints(
        discountGroup.discountPercent
      );

      return basisPoints === undefined
        ? Effect.fail(
            new CustomerDiscountConfigurationError({
              message:
                "Dotypos customer discounts must convert exactly to integer basis points from 1 through 10,000.",
              discountGroupId: discountGroup.discountGroupId,
              discountPercent: discountGroup.discountPercent,
            })
          )
        : Effect.succeed(basisPoints);
    }),
    Effect.map(({ basisPoints, discountGroup, dotyposCustomerId, locale }) =>
      Option.some<DiscountCandidate>({
        discount: {
          id: deriveOpaqueDiscountId({
            providerNamespace,
            providerReference: discountGroup.discountGroupId,
          }),
          label: customerDiscountLabel(locale),
          staffLabel: customerDiscountLabel(staffLocale),
          adjustment: {
            kind: "percentage",
            basisPoints,
          },
        },
        provenance: {
          providerNamespace,
          providerReference: discountGroup.discountGroupId,
          details: {
            discountGroupId: discountGroup.discountGroupId,
            dotyposCustomerId,
          },
        },
      })
    ),
    Effect.mapError(
      DiscountProviderError.fromCause({
        reason: "malformed_configuration",
        message: "The Dotypos customer discount is malformed.",
      })
    )
  );
};
