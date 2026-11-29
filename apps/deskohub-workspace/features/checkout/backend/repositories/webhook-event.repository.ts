import { WebhookEventRepository as Repository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/webhook-event.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

export class WebhookEventRepository extends Repository {
  static Live = this.Default.pipe(Layer.provide(WorkspaceDatabase.Default));
}

export type {
  IWebhookEventRepository,
  WebhookEventIdentity,
} from "@deskohub/workspace-backend/features/checkout/backend/repositories/webhook-event.repository";
