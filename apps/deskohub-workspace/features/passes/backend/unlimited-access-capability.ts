import { issueUnlimitedAccessToken } from "@deskohub/workspace-backend/features/passes/backend/unlimited-access-capability";
import type { ReservationAccessTokenOptions } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token";
import { Effect } from "effect";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { withVercelPreviewProtectionBypass } from "@/features/checkout/backend/checkout/vercel-preview-protection-bypass";
import type { Locale } from "@/features/i18n";
import type { OrderId } from "@/features/order";
import { getUnlimitedAccessPath } from "../routes";
import { unlimitedAccessTokenQueryParam } from "../unlimited-access";

export {
  exchangeUnlimitedAccessToken,
  getUnlimitedAccessCookieName,
  openUnlimitedAccessCookie,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-access-capability";

export const createUnlimitedAccessUrl = Effect.fn("passes.access.createUrl")(
  function* (
    input: {
      readonly orderId: OrderId;
      readonly holderAccountId: CustomerAccountId;
      readonly locale: Locale;
      readonly origin: URL;
    },
    options: ReservationAccessTokenOptions = {}
  ) {
    const { orderId, locale, origin } = input;
    const token = yield* issueUnlimitedAccessToken(input, options);
    const url = new URL(getUnlimitedAccessPath(locale, orderId), origin);
    url.searchParams.set(unlimitedAccessTokenQueryParam, token);
    yield* withVercelPreviewProtectionBypass(url, { setBypassCookie: true });
    return url.href;
  }
);
