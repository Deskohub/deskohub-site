import { AsyncLocalStorage } from "node:async_hooks";
import type { HttpExchangeResponse } from "@deskohub/workspace-rpc";
import { magicLinkPreviewE2ELogCode } from "./magic-link-policy";
import type { AuthorizedMagicLinkLine } from "./send-magic-link-email";

type PreviewDelivery = NonNullable<
  typeof HttpExchangeResponse.Type.previewSignInEmail
>;

const delivery = new AsyncLocalStorage<PreviewDelivery[]>();

export const capturePreviewAuthDelivery = async <A>(
  handle: () => Promise<A>
) => {
  const request: PreviewDelivery[] = [];
  const result = await delivery.run(request, handle);
  return { result, email: request[0] };
};

export const reportPreviewAuthDelivery = (line: AuthorizedMagicLinkLine) => {
  const request = delivery.getStore();
  if (request && line.code === magicLinkPreviewE2ELogCode) {
    request[0] = { recipient: line.recipient, text: line.text };
  }
};
