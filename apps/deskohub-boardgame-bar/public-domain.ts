import { siteConstants } from "@/shared/utils/constants";

type PublicDomainSources = {
  vercelUrl: string | undefined;
  productionUrl: string | undefined;
  nodeEnv: string | undefined;
  port: string | undefined;
};

type MetadataBaseSources = {
  vercelEnv: "production" | "preview" | "development" | undefined;
  vercelUrl: string | undefined;
  nodeEnv: string | undefined;
};

/**
 * Resolves the site's public origin: the browser's own origin, then the
 * deployment URL, then the production URL, then the local dev server, and
 * finally the public brand domain.
 */
export const resolvePublicDomain = ({
  vercelUrl,
  productionUrl,
  nodeEnv,
  port,
}: PublicDomainSources): string => {
  if (typeof window !== "undefined") return window.location.origin;
  if (vercelUrl) return vercelUrl;
  if (productionUrl) return productionUrl;
  if (nodeEnv === "development") {
    return `http://localhost:${port || 3000}`;
  }
  return `https://${siteConstants.brand.publicDomain}`;
};

/**
 * Resolves Next.js `metadataBase` for localized canonical and alternate links.
 * Production always uses the brand origin so deployment-specific hosts never
 * appear in canonicals; previews use their own preview URL when available and
 * never claim the production origin.
 */
export const resolveMetadataBase = ({
  vercelEnv,
  vercelUrl,
  nodeEnv,
}: MetadataBaseSources): URL | null => {
  if (vercelEnv === "production" || (!vercelEnv && nodeEnv === "production")) {
    return new URL(`https://${siteConstants.brand.publicDomain}`);
  }
  if (vercelEnv === "preview" && vercelUrl) {
    return new URL(vercelUrl);
  }
  return null;
};
