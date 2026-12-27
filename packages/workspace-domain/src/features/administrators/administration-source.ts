import { administrationSources } from "@deskohub/workspace-admin-api/administration-source";
import type { AdministratorAccountActor } from "./account-role";

export { administrationSources };

export type AdministrationSource = (typeof administrationSources)[number];

/** The administrator account acting, and the channel it acts through. */
export type AdministrationActor = {
  readonly source: AdministrationSource;
  readonly administrator: AdministratorAccountActor;
};
