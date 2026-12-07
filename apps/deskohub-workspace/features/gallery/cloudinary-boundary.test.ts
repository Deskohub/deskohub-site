import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";

const workspaceRoot = resolve(import.meta.dir, "../..");
const cloudinaryServerModule = "@deskohub/cloudinary" + "/server";
const cloudinaryRuntimeModule = "@deskohub/cloudinary" + "/runtime";
const runtimeTest =
  "features/gallery/backend/load-venue-photos.control-flow.test.ts";

const allowedServerImports = new Set([
  // The avatar test supplies a mock layer for the Cloudinary service tag.
  "features/account/backend/customer-avatar.service.test.ts",
  "features/email-campaigns/backend/campaign-image.service.test.ts",
]);

const gallerySearchModule =
  "features/gallery/backend/get-cloudinary-images.server.ts";
const gallerySearchModuleSpecifier =
  "@/features/gallery/backend/get-cloudinary-images.server";
const customerAvatarService =
  "features/account/backend/customer-avatar.service.ts";
const workspaceBackendRoot = resolve(
  workspaceRoot,
  "../../packages/workspace-backend"
);
const customerAvatarStorage =
  "src/features/account/backend/customer-avatar-storage.ts";

test("Cloudinary server reads stay behind cached workspace boundaries", async () => {
  const offenders: string[] = [];

  for (const filePath of await listSourceFiles(workspaceRoot)) {
    const specifiers = importedModules(await readFile(filePath, "utf8"));

    const relativePath = relative(workspaceRoot, filePath);
    if (
      (specifiers.has(cloudinaryServerModule) &&
        !allowedServerImports.has(relativePath)) ||
      (specifiers.has(cloudinaryRuntimeModule) && relativePath !== runtimeTest)
    ) {
      offenders.push(relativePath);
    }
  }

  expect(offenders).toEqual([]);
});

test("gallery results are shared across server instances", async () => {
  // A per-instance cache refetches Cloudinary on every cold start; with the
  // former Search API lookup that exhausted the shared rate limit (HTTP 420)
  // during E2E reruns.
  const gallerySource = await readWorkspaceSource(gallerySearchModule);
  expect(gallerySource).toMatch(/(^|\n)\s*"use cache: remote";/);
});

test("gallery searches stay server-only and cannot enumerate avatar assets", async () => {
  const gallerySource = await readWorkspaceSource(gallerySearchModule);
  expect(gallerySource).toContain('import "server-only";');
  expect(gallerySource).not.toMatch(/(^|\n)\s*["']use server["'];?/);

  const galleryProviderCalls: string[] = [];
  const avatarStagingListings: string[] = [];
  const broadSearches: string[] = [];

  for (const filePath of await listSourceFiles(workspaceRoot)) {
    const relativePath = relative(workspaceRoot, filePath);
    if (
      relativePath.endsWith(".test.ts") ||
      relativePath.endsWith(".test.tsx")
    ) {
      continue;
    }

    const contents = await readFile(filePath, "utf8");
    if (contents.includes(gallerySearchModuleSpecifier)) {
      expect(contents).not.toMatch(/(^|\n)\s*["']use client["'];?/);
      expect(contents).not.toMatch(/(^|\n)\s*["']use server["'];?/);
    }
    if (/\bgetGalleryImages\s*\(/.test(contents)) {
      galleryProviderCalls.push(relativePath);
    }
    if (/\blistFolderAssets\s*\(/.test(contents)) {
      avatarStagingListings.push(relativePath);
    }
    if (
      /\.(?:searchAll|searchByExpression|searchByFolder|listTaggedAssets)\s*\(/.test(
        contents
      )
    ) {
      broadSearches.push(relativePath);
    }
  }

  for (const filePath of await listSourceFiles(workspaceBackendRoot)) {
    const relativePath = relative(workspaceBackendRoot, filePath);
    if (
      relativePath.endsWith(".test.ts") ||
      relativePath.endsWith(".test.tsx")
    ) {
      continue;
    }

    const contents = await readFile(filePath, "utf8");
    if (/\blistFolderAssets\s*\(/.test(contents)) {
      avatarStagingListings.push(`workspace-backend/${relativePath}`);
    }
    if (
      /\.(?:searchAll|searchByExpression|searchByFolder|listTaggedAssets)\s*\(/.test(
        contents
      )
    ) {
      broadSearches.push(`workspace-backend/${relativePath}`);
    }
  }

  expect(galleryProviderCalls).toEqual([]);
  // Only the backend avatar storage module may enumerate avatar staging assets.
  expect(avatarStagingListings).toEqual([
    `workspace-backend/${customerAvatarStorage}`,
  ]);
  expect(broadSearches).toEqual([]);

  const avatarSource = await readWorkspaceSource(customerAvatarService);
  expect(avatarSource).toContain('import "server-only";');
});

// Module specifiers the file loads or mocks, ignoring plain string literals
// such as banned-import lists in other boundary tests.
function importedModules(contents: string): Set<string> {
  const pattern =
    /(?:\bfrom|\bimport|\bimport\s*\(|\bmock\.module\s*\()\s*["']([^"']+)["']/g;
  return new Set(Array.from(contents.matchAll(pattern), (match) => match[1]));
}

async function readWorkspaceSource(relativePath: string): Promise<string> {
  return readFile(resolve(workspaceRoot, relativePath), "utf8");
}

async function listSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.flatMap((entry) => {
      if (entry.name === "node_modules" || entry.name === ".next") return [];

      const path = resolve(directory, entry.name);

      if (entry.isDirectory()) return listSourceFiles(path);
      if ([".ts", ".tsx"].includes(extname(entry.name))) return [path];

      return [];
    })
  );

  return files.flat();
}
