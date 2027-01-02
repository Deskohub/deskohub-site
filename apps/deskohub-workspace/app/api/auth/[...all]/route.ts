import { handleLocalAuthRequest } from "@/features/account/server/local-auth-handler.server";
import {
  answerCutSignInLink,
  openSignInLinkAsPage,
  opensSignInLinkAsPage,
} from "@/features/account/server/sign-in-link-page";
import { routeBetterAuth } from "@/shared/rpc/better-auth-gateway.server";

/**
 * The official Better Auth GET/POST handler. Better Auth resolves the
 * endpoint from the request URL, so the catch-all context is not forwarded.
 * Every response is forced to private, no-store: redirects and Set-Cookie
 * headers are preserved, caching is not.
 */
const handleAuthRequest = async (request: Request): Promise<Response> => {
  const response = await routeBetterAuth(request, handleLocalAuthRequest);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
};

/** A person who opens the link of a sign-in email gets a page either way. */
export const GET = async (request: Request): Promise<Response> =>
  opensSignInLinkAsPage(request)
    ? openSignInLinkAsPage(request, handleAuthRequest)
    : answerCutSignInLink(request, await handleAuthRequest(request));

export { handleAuthRequest as POST };
