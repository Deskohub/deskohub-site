import { attachmentContentDisposition } from "@deskohub/workspace-backend/shared/backend/utils/attachment-content-disposition";
import { markPrivateResponse } from "./private-response";

/** A private file download, named as `attachmentContentDisposition` names it. */
export const createDownloadResponse = ({
  body,
  contentType,
  filename,
}: {
  readonly body: BodyInit;
  readonly contentType: string;
  /** An ASCII file name such as `WS-FV-2026-000042.pdf`. */
  readonly filename: string;
}) =>
  markPrivateResponse(
    new Response(body, {
      headers: {
        "Content-Disposition": attachmentContentDisposition(filename),
        "Content-Type": contentType,
      },
    })
  );
