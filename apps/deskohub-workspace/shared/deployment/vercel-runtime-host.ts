import { attachDatabasePool, waitUntil } from "@vercel/functions";
import { registerRuntimeHost } from "./runtime-lifecycle";

/**
 * Makes Vercel the Workspace's serverless host: `waitUntil` keeps an
 * invocation running for work after its response, and `attachDatabasePool`
 * keeps the instance awake while pools close released connections. Both do
 * nothing outside a Vercel function, so a container host can register them
 * too.
 */
export const registerVercelRuntimeHost = () =>
  registerRuntimeHost({ waitUntil, attachDatabasePool });
