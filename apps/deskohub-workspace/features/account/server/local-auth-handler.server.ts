import "server-only";

/**
 * The in-process Better Auth handler. It loads Better Auth and its database
 * pool on the first request that runs locally, so a deployment whose auth
 * runs on the backend never does.
 */
export const handleLocalAuthRequest = async (request: Request) => {
  const { auth } = await import("./auth.server");
  return auth.handler(request);
};
