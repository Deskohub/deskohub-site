import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import FileText from "lucide-react-native/icons/file-text";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { LiveMessage } from "../../ui/controls";
import { Icon } from "../../ui/icon";
import { ListRow } from "../../ui/list";
import { color } from "../../ui/tokens";
import { postOrderInvoicePageAtom } from "./post-order-invoice";

/** Opens the protected website form to create or resend a post-order invoice. */
export function PostOrderInvoiceAction({
  orderId,
}: {
  readonly orderId: CustomerReservationOrderId;
}) {
  const locale = useAppLocale();
  const request = useAtomValue(postOrderInvoicePageAtom(orderId));
  const openPage = useAtomSet(postOrderInvoicePageAtom(orderId));
  const failed = AsyncResult.isFailure(request);

  return (
    <>
      <ListRow
        kind="action"
        icon={FileText}
        label={m.reservations_invoice_manage({}, { locale })}
        trailing={<Icon icon={FileText} size={20} color={color.ink3} />}
        disabled={request.waiting}
        onPress={() => openPage()}
      />
      <LiveMessage
        role="alert"
        message={
          failed
            ? m.reservations_invoice_manage_failed({}, { locale })
            : undefined
        }
      />
    </>
  );
}
