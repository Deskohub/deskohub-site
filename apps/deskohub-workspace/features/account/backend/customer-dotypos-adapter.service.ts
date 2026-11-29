export type {
  DotyposCustomerError,
  ExactEmailCustomerMatch,
} from "@deskohub/workspace-backend/features/account/backend/customer-dotypos-adapter.service";

import { CustomerDotyposAdapter as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-dotypos-adapter.service";
import { Layer } from "effect";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";

export class CustomerDotyposAdapter extends Capability {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDotyposLayer));
}
