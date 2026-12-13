import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { Data, Effect } from "effect";
import { Atom } from "effect/reactivity";
import { Platform } from "react-native";
import { apiOrigin } from "../../auth/auth-client";
import { CustomerApi } from "../../customer-api/customer-api.service";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import { customerRead } from "../../customer-api/customer-request";
import { openSitePage } from "../../routing/open-site-page";
import { postOrderInvoiceSiteUrl } from "./post-order-invoice-path";

class PostOrderInvoicePageOpenFailed extends Data.TaggedError(
  "PostOrderInvoicePageOpenFailed"
) {}

const openInvoicePage = (orderId: CustomerReservationOrderId) =>
  Effect.flatMap(CustomerApi, (api) =>
    api.reservations.getPostOrderInvoiceLink({
      params: { orderId },
    })
  ).pipe(
    customerRead({ accountRead: false }),
    Effect.flatMap(({ path, locale }) => {
      const url = postOrderInvoiceSiteUrl(path, apiOrigin, orderId, locale);
      if (!url) return Effect.fail(new PostOrderInvoicePageOpenFailed());
      return Effect.tryPromise({
        try: async () => {
          if (Platform.OS === "web") globalThis.location.assign(url);
          else await openSitePage(url);
        },
        catch: () => new PostOrderInvoicePageOpenFailed(),
      });
    })
  );

/** Opens the protected create/resend invoice page from the signed-in account. */
export const postOrderInvoicePageAtom = Atom.family(
  (orderId: CustomerReservationOrderId) =>
    customerDataRuntime.fn(() => openInvoicePage(orderId))
);
