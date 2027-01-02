/**
 * The header every customer API request carries. A browser can't send a
 * custom header cross-site without a CORS preflight the API never grants, so
 * the origin check refuses any request without it.
 */
export const customerApiClientHeader = {
  name: "x-deskohub-client",
  value: "workspace-customer-api",
} as const;
