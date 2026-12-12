import { apiOrigin } from "../auth/auth-client";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { openSitePage } from "../routing/open-site-page";
import { sitePageUrl } from "../routing/site-page";
import { ListGroup, ListRow } from "../ui/list";
import { useToast } from "../ui/toast";

/** No session or grant is forwarded. The website authenticates the staff member independently. */
export const dashboard = {
  overview: (locale: AppLocale) =>
    openSitePage(sitePageUrl("/admin", apiOrigin, locale), {
      failIfBlocked: true,
    }),
};

export function AdministrationLink() {
  const locale = useAppLocale();
  const toast = useToast();
  return (
    <ListGroup>
      <ListRow
        label={m.assistants_administration({}, { locale })}
        onPress={() =>
          dashboard.overview(locale).catch(() =>
            toast.show({
              message: m.reservations_pricing_open_failed({}, { locale }),
              tone: "neutral",
            })
          )
        }
      />
    </ListGroup>
  );
}
