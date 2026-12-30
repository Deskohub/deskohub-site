import { testEmailAddress } from "@deskohub/test-email";

/** Where the stand-in providers answer, as the production services call them. */
export const origins = {
  nexi: "https://nexi.test",
  dotypos: "https://dotypos.test",
  igloohome: "https://igloohome.test",
  posthog: "https://posthog.test",
  website: "https://workspace.deskohub.cz",
} as const;

/**
 * Hosts the services always call at their real names. The network has no way
 * out, so the stand-ins answer for them there.
 */
const fixedHosts = [
  "api.resend.com",
  "cloudtasks.googleapis.com",
  "metadata.google.internal",
  "oauth2.googleapis.com",
  "www.googleapis.com",
] as const;

export const workers = {
  tasks: "http://tasks-worker:8080",
  tasksInvoker: testEmailAddress("tasks-invoker"),
  scheduler: "http://scheduler-worker:8080",
  schedulerInvoker: testEmailAddress("scheduler-invoker"),
} as const;

export const services = {
  api: "http://api:8080",
  webhooks: "http://webhooks:8080",
} as const;

/** Every host name the stand-ins answer to. */
export const providerHosts = [
  ...Object.values(origins).map((origin) => new URL(origin).hostname),
  ...fixedHosts,
];
