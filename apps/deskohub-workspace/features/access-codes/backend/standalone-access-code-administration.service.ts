import { StandaloneAccessCodeAdministration as Capability } from "@deskohub/workspace-backend/features/access-codes/backend/standalone-access-code-administration.service";
import { Layer } from "effect";
import { WorkspaceIgloohomeLayer } from "@/shared/backend/config/igloohome.config";
import { StandaloneAccessCodeAttemptLogRepository } from "./standalone-access-code-attempt-log.repository";

export { StandaloneAccessCodeCreationError } from "@deskohub/workspace-backend/features/access-codes/backend/standalone-access-code-administration.service";

export class StandaloneAccessCodeAdministration extends Capability {
  static Live = this.Default.pipe(
    Layer.provide(StandaloneAccessCodeAttemptLogRepository.Live),
    Layer.provide(WorkspaceIgloohomeLayer)
  );
}
