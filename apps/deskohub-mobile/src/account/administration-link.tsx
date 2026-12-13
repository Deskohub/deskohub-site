import type { ReactElement } from "react";
import { useState } from "react";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { openWorkspacePage } from "../routing/open-workspace-page";
import { staffWorkflowLinks } from "../staff-ports";
import { ListGroup, ListRow } from "../ui/list";
import type { WithRequiredChildren } from "../ui/required-children";
import { useToast } from "../ui/toast";

const StaffMenu: WithRequiredChildren<
  typeof ListGroup,
  [
    overview: ReactElement,
    toggle: ReactElement,
    workflows: false | ReactElement[],
  ]
> = ListGroup;

/** No session or grant is forwarded. The website authenticates the staff member independently. */
export const dashboard = {
  overview: (locale: AppLocale) => openWorkspacePage("/admin", locale),
};

export function AdministrationLink() {
  const locale = useAppLocale();
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const reportFailure = () =>
    toast.show({
      message: m.reservations_pricing_open_failed({}, { locale }),
      tone: "neutral",
    });

  return (
    <StaffMenu>
      <ListRow
        label={m.assistants_administration({}, { locale })}
        onPress={() => dashboard.overview(locale).catch(reportFailure)}
      />
      <ListRow
        label={
          expanded
            ? m.staff_workflow_hide({}, { locale })
            : m.staff_workflow_more({}, { locale })
        }
        onPress={() => setExpanded((current) => !current)}
      />
      {expanded &&
        staffWorkflowLinks.map((workflow) => {
          return (
            <ListRow
              key={workflow.path}
              label={workflow.label(locale)}
              onPress={() => workflow.open(locale).catch(reportFailure)}
            />
          );
        })}
    </StaffMenu>
  );
}
