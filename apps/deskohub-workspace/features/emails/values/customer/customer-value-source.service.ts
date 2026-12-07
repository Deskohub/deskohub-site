import {
  CustomerActivityReads,
  deliveryCustomerValueSource,
} from "@deskohub/workspace-backend/features/emails/values/customer/customer-value-source.service";
import { Effect, Layer } from "effect";
import { AdministrationService } from "@/features/administration/administration.service";
import { DiscountAdministration } from "@/features/discounts/admin/discount-administration.service";

export {
  administratorCustomerValueSource,
  deliveryCustomerValueSource,
} from "@deskohub/workspace-backend/features/emails/values/customer/customer-value-source.service";

const customerActivityReadsLive = Layer.effect(
  CustomerActivityReads,
  Effect.gen(function* () {
    const { loadCustomerActivityStrict } = yield* AdministrationService;
    return { loadCustomerActivityStrict };
  })
).pipe(Layer.provide(AdministrationService.Live));

export const deliveryCustomerValueSourceLive = deliveryCustomerValueSource.pipe(
  Layer.provide(
    Layer.mergeAll(DiscountAdministration.Live, customerActivityReadsLive)
  )
);
