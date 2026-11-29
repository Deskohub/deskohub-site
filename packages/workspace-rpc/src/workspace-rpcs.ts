import { CapabilitiesRpcs } from "./capabilities";
import { EmailPreferencesRpcs } from "./email-preferences";

export const WorkspaceRpcs = EmailPreferencesRpcs.merge(CapabilitiesRpcs);
