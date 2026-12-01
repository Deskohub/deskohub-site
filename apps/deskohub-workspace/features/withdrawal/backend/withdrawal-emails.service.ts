import { WithdrawalEmails as Emails } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-emails.service";
import { Layer } from "effect";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";

export class WithdrawalEmails extends Emails {
  static Live = this.Default.pipe(Layer.provide(WorkspaceEmailLayer));
}
