import { PaymentAdministrationService as Capability } from "@deskohub/workspace-backend/features/administration/payment-administration.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceNexiLayer } from "@/shared/backend/config/nexi.config";

export type {
  AdministrationOperation,
  AdministrationOrder,
  IPaymentAdministrationService,
} from "@deskohub/workspace-backend/features/administration/payment-administration.service";

export class PaymentAdministrationService extends Capability {
  static Live = this.Default.pipe(
    Layer.provide(Layer.merge(WorkspaceDatabase.Default, WorkspaceNexiLayer))
  );
}
