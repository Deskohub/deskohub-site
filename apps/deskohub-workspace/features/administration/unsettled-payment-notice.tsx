import type { Locale } from "@/features/i18n";
import { m } from "./i18n";
import { NexiOrderLink } from "./nexi-order-link";
import { AdministrationAlert } from "./notice";

/** Tells staff to settle a payment's money in Nexi, with its order there. */
export function UnsettledPaymentNotice({
  locale,
  message,
  nexiOrderId,
}: {
  readonly locale: Locale;
  readonly message: string;
  readonly nexiOrderId: string | null;
}) {
  return (
    <AdministrationAlert className="mb-5" role="alert" status="error">
      <p className="font-semibold">
        {m.administrationReservationLifecyclePaymentNeedsReview({}, { locale })}
      </p>
      <p>{message}</p>
      {nexiOrderId && (
        <p className="mt-1">
          <NexiOrderLink locale={locale} orderId={nexiOrderId}>
            {m.administrationNexiOrderName(
              { orderId: nexiOrderId },
              { locale }
            )}
          </NexiOrderLink>
        </p>
      )}
    </AdministrationAlert>
  );
}
