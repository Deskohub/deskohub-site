import { StandaloneAccessCodeAttemptLogRepository as Capability } from "@deskohub/workspace-backend/features/access-codes/backend/standalone-access-code-attempt-log.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export {
  type IStandaloneAccessCodeAttemptLogRepository,
  type StandaloneAccessCodeAttempt,
  StandaloneAccessCodeAttemptLogStorageError,
  type StandaloneAccessCodeAttemptTerminalResolution,
  type StandaloneAccessCodeCreatedAttemptTerminal,
} from "@deskohub/workspace-backend/features/access-codes/backend/standalone-access-code-attempt-log.repository";

export class StandaloneAccessCodeAttemptLogRepository extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}
