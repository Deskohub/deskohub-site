import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Context, type Effect } from "effect";

export class BookingDeviceConsent extends Context.Service<
  BookingDeviceConsent,
  {
    readonly record: (input: {
      readonly accountId: CustomerAccountId;
      readonly locale: SupportedLocale;
    }) => Effect.Effect<void>;
  }
>()("@deskohub-workspace/reservation/BookingDeviceConsent") {}
