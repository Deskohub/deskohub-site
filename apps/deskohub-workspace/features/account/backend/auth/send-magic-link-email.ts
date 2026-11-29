import {
  isSyntheticE2EEmailRecipient,
  magicLinkPreviewE2ELogCode,
} from "@deskohub/workspace-backend/features/account/auth/magic-link-policy";
import {
  type AuthorizedMagicLinkLine,
  type MagicLinkDeliveryEnvironment,
  type MagicLinkEmailRenderer,
  makeMagicLinkEmailDelivery as makeDelivery,
} from "@deskohub/workspace-backend/features/account/auth/send-magic-link-email";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";

export {
  type MagicLinkDeliveryRequest,
  magicLinkDeliveryEnvironment,
} from "@deskohub/workspace-backend/features/account/auth/send-magic-link-email";

export const makeMagicLinkEmailDelivery = (
  render: MagicLinkEmailRenderer,
  environment: MagicLinkDeliveryEnvironment
) =>
  makeDelivery(
    render,
    environment,
    WorkspaceEmailLayer,
    emitAuthorizedMagicLinkLine
  );

/** Only the two authorized Vercel or local synthetic bearer channels use this emitter. */
const emitAuthorizedMagicLinkLine = (line: AuthorizedMagicLinkLine) => {
  // biome-ignore lint/suspicious/noConsole: Explicitly authorized Preview E2E and local development link delivery channel
  console.log(JSON.stringify(line));
};

export const logForwardedPreviewSignInEmail = (email: {
  readonly recipient: string;
  readonly text: string;
}) => {
  if (!isSyntheticE2EEmailRecipient(email.recipient)) return;
  emitAuthorizedMagicLinkLine({
    code: magicLinkPreviewE2ELogCode,
    message: "Synthetic preview magic-link text body for E2E retrieval.",
    ...email,
  });
};
