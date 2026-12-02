import "server-only";

import { CustomerAvatarService as Capability } from "@deskohub/workspace-backend/features/account/backend/customer-avatar.service";
import {
  CustomerAvatarSettings as CustomerAvatarSettingsCapability,
  resolveCustomerAvatarNamespace,
} from "@deskohub/workspace-backend/features/account/backend/customer-avatar-storage";
import { Layer } from "effect";
import { env } from "@/env";
import { WorkspaceCloudinaryLayer } from "@/shared/backend/cloudinary";
import { CustomerAccountSections } from "./customer-account-sections";

export {
  CustomerAvatarProviderError,
  type CustomerAvatarRejectionReason,
  CustomerAvatarUnavailableError,
  deriveCustomerAvatarNamespace,
  resolveCustomerAvatarNamespace,
} from "@deskohub/workspace-backend/features/account/backend/customer-avatar-storage";

/** The website's avatar namespace, resolved once from its deployment. */
export class CustomerAvatarSettings extends CustomerAvatarSettingsCapability {
  static Live = Layer.sync(CustomerAvatarSettingsCapability, () => ({
    namespace: resolveCustomerAvatarNamespace(env),
  }));
}

export class CustomerAvatarService extends Capability {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAvatarSettings.Live,
        CustomerAccountSections.Live,
        WorkspaceCloudinaryLayer
      )
    )
  );
}
