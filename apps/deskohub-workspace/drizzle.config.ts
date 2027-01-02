import { optionalUrlEnvSchema } from "@deskohub/workspace-domain/shared/env/client-env.schema";
import { urlStringSchema } from "@deskohub/workspace-domain/shared/utils/url-schema";
import { defineConfig } from "drizzle-kit";
import { Schema } from "effect";
import { normalizePostgresConnectionUrl } from "./db/postgres-connection-url";

const { DATABASE_URL, DATABASE_URL_UNPOOLED } = Schema.decodeUnknownSync(
  Schema.Struct({
    DATABASE_URL: urlStringSchema,
    DATABASE_URL_UNPOOLED: optionalUrlEnvSchema,
  })
)({
  DATABASE_URL: process.env.DATABASE_URL,
  DATABASE_URL_UNPOOLED: process.env.DATABASE_URL_UNPOOLED,
});

export default defineConfig({
  schema: [
    "../../packages/workspace-backend/src/db/schema/migration-schema.ts",
    "../../packages/workspace-backend/src/db/schema/auth.ts",
  ],
  out: "../../packages/workspace-backend/src/db/migrations",
  dialect: "postgresql",
  schemaFilter: ["public", "auth"],
  dbCredentials: {
    url: normalizePostgresConnectionUrl(DATABASE_URL_UNPOOLED ?? DATABASE_URL),
  },
});
