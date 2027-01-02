"use client";

import { useRouter } from "next/navigation";
import { getLocalizedPagePath } from "@/features/i18n/routing";
import { Button } from "@/shared/components/ui/button";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { getAdministrationReservation } from "./actions";
import { AdministrationLink as Link } from "./admin-link";
import { CustomerSearch } from "./customer-search";
import { m } from "./i18n";
import { useListNavigation } from "./list-loading";
import {
  type ReservationListQuery,
  reservationListQuery,
} from "./reservation-list-query";

/**
 * Finds a reservation by any ID tied to it, or its customer by part of a name
 * or email, whose match lists that customer's reservations. On the list
 * itself, `query` keeps its filters and order.
 */
export function ReservationLookup({
  query = reservationListQuery.parse({}),
  variant = "card",
}: {
  readonly query?: ReservationListQuery;
  readonly variant?: "card" | "toolbar";
}) {
  const router = useRouter();
  const openList = useListNavigation();
  const locale = useRouteLocale();
  const { executeAsync } = useWorkspaceAction(getAdministrationReservation, {});

  const open = async (identifier: string) => {
    const failed = (message?: string) => ({
      error: message ?? m.administrationReservationLookupFailed({}, { locale }),
    });
    const result = await executeAsync({ identifier }).catch(() => undefined);
    if (!result?.data) return failed(result?.serverError);
    const { reservationId } = result.data;
    if (!reservationId) return "not_found";
    router.push(
      getLocalizedPagePath(
        locale,
        "/[locale]/admin/reservations/[reservationId]",
        { reservationId }
      )
    );
    return "opened";
  };

  return (
    <CustomerSearch
      direct={{
        open,
        label: m.administrationReservationLookupLabel({}, { locale }),
        placeholder: m.administrationReservationLookupPlaceholder(
          {},
          { locale }
        ),
        submitLabel: m.administrationReservationLookupSubmit({}, { locale }),
        emptyMessage: m.administrationReservationLookupNoMatch({}, { locale }),
      }}
      renderCustomerAction={({ id: customerId }, closeResults) => {
        const href = reservationListQuery.customerHref(query, customerId);
        return (
          <Button asChild size="sm" variant="secondary" wrap>
            <Link
              href={href}
              onNavigate={(event) => {
                event.preventDefault();
                closeResults();
                openList(href);
              }}
            >
              {m.administrationReservationLookupShowReservations(
                {},
                { locale }
              )}
            </Link>
          </Button>
        );
      }}
      variant={variant}
    />
  );
}
