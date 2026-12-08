import { consentCookieName } from "@deskohub/workspace-customer-api/consent-banner";

const sessionCookieName = /^(?:__Secure-)?better-auth\.session_token$/;
const gatewayCookieName =
  /^(?:__Secure-)?better-auth\.(?:better-auth-passkey|state|oauth_state|dont_remember|session_token\.oauth_logout_confirmation|(?:session_data|account_data)(?:\.\d+)?)$/;
const capabilityCookieName =
  /^__Host-deskohub-(?:reservation-access|reservation-invitation|unlimited-access)-[a-zA-Z0-9_-]{43}$/;

export const allowlistCallerCookies = (
  header: string | null | undefined,
  scope:
    | "caller"
    | "better-auth"
    | "protected-reservation"
    | "customer" = "caller"
): string | undefined => {
  if (!header) return undefined;

  const allowed = header
    .split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => {
      const separator = cookie.indexOf("=");
      if (separator < 1 || /[,\r\n\0]/.test(cookie)) return false;
      const name = cookie.slice(0, separator);
      if (sessionCookieName.test(name)) return true;
      if (scope === "customer") return false;
      // Better Auth mirrors the device's consent choice into the account
      // ledger when it creates a session.
      return scope === "better-auth"
        ? gatewayCookieName.test(name) || name === consentCookieName
        : capabilityCookieName.test(name) ||
            (scope === "caller" &&
              name === "__Host-workspace-marketing-pending");
    });

  return allowed.join("; ") || undefined;
};
