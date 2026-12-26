// Decides whether a range of commits changes what the native mobile bundle
// ships, so an over-the-air update of it would differ. `mobile-ota-release.ts`
// decides which commit may be published.

import { readChangedFiles, readGitFile } from "./git-history";

export interface LockfileWorkspace {
  readonly name?: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

export interface LockfilePackageMeta {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly optionalPeers?: readonly string[];
}

export interface LockfilePackageEntry {
  readonly specifier: string;
  readonly integrity: string;
  readonly meta: LockfilePackageMeta;
}

export interface ParsedBunLock {
  readonly workspaces: Readonly<Record<string, LockfileWorkspace>>;
  readonly packages: Readonly<Record<string, LockfilePackageEntry>>;
  readonly patchedDependencies: Readonly<Record<string, string>>;
}

export interface MobileOtaChangeInput {
  readonly changedFiles: readonly string[];
  readonly beforeLockfile?: string | null;
  readonly afterLockfile?: string | null;
  readonly beforePatchedDependencies?: Readonly<Record<string, string>> | null;
  readonly afterPatchedDependencies?: Readonly<Record<string, string>> | null;
}

export interface MobileOtaDecision {
  readonly shouldPublish: boolean;
  readonly reason: string;
}

const MOBILE_WORKSPACE_PATH = "apps/deskohub-mobile";

const DIRECT_RUNTIME_PREFIXES = [
  "apps/deskohub-mobile/app/",
  "apps/deskohub-mobile/assets/",
  "apps/deskohub-mobile/code-signing/",
  "apps/deskohub-mobile/messages/",
  "apps/deskohub-mobile/modules/",
  "apps/deskohub-mobile/plugins/",
  "apps/deskohub-mobile/project.inlang/",
  "apps/deskohub-mobile/src/",
  "packages/brand-motion/src/",
  "packages/brand-tokens/src/",
  "packages/i18n/messages/reservations/",
  "packages/i18n/src/",
  "packages/phone-number/src/",
  "packages/reservation/src/",
  "packages/standard-schema/src/",
  "packages/test-email/src/",
  "packages/workspace-customer-api/src/",
  "packages/workspace-ports/src/",
] as const;

const DIRECT_RUNTIME_EXACT_FILES = new Set<string>([
  ".github/workflows/mobile-ota.yml",
  "apps/deskohub-mobile/app.config.ts",
  "apps/deskohub-mobile/app.json",
  "apps/deskohub-mobile/eas.json",
  "apps/deskohub-mobile/index.ts",
  "apps/deskohub-mobile/package.json",
  "apps/deskohub-mobile/tsconfig.json",
  "packages/brand-motion/package.json",
  "packages/brand-tokens/package.json",
  "packages/i18n/package.json",
  "packages/phone-number/package.json",
  "packages/reservation/package.json",
  "packages/standard-schema/package.json",
  "packages/test-email/package.json",
  "packages/workspace-customer-api/package.json",
  "packages/workspace-ports/package.json",
]);

const EXCLUDED_EXACT_FILES = new Set<string>([
  "apps/deskohub-mobile/src/auth/web-sign-in.ts",
  "apps/deskohub-mobile/src/auth/web-sign-in-failure.ts",
  "packages/brand-tokens/src/brand-theme.css",
  "packages/i18n/src/action.ts",
  "packages/i18n/src/next.ts",
  "packages/i18n/src/request-locale.ts",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toStringRecord = (value: unknown): Readonly<Record<string, string>> => {
  if (!isRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      result[key] = entry;
    }
  }
  return result;
};

const toStringArray = (value: unknown): readonly string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

export const isExcludedMobileOtaPath = (filePath: string): boolean => {
  if (EXCLUDED_EXACT_FILES.has(filePath)) return true;
  if (filePath.endsWith(".md")) return true;
  if (/\.test\.[^/]+$/.test(filePath) || /\.spec\.[^/]+$/.test(filePath)) {
    return true;
  }
  if (filePath.includes("/testing/")) return true;
  if (/\.web\.[^/]+$/.test(filePath)) return true;
  if (
    filePath.startsWith("packages/workspace-customer-api/src/") &&
    filePath.endsWith(".golden.json")
  ) {
    return true;
  }
  return false;
};

export const isDirectMobileRuntimePath = (filePath: string): boolean => {
  if (isExcludedMobileOtaPath(filePath)) return false;
  if (DIRECT_RUNTIME_EXACT_FILES.has(filePath)) return true;
  return DIRECT_RUNTIME_PREFIXES.some((prefix) => filePath.startsWith(prefix));
};

export const parseBunLock = (text: string): ParsedBunLock => {
  const parsed: unknown = Bun.JSONC.parse(text);
  if (!isRecord(parsed)) {
    throw new Error("bun.lock did not parse to an object");
  }

  const workspaces: Record<string, LockfileWorkspace> = {};
  if (isRecord(parsed.workspaces)) {
    for (const [wsPath, rawWs] of Object.entries(parsed.workspaces)) {
      if (!isRecord(rawWs)) continue;
      workspaces[wsPath] = {
        ...(typeof rawWs.name === "string" ? { name: rawWs.name } : {}),
        dependencies: toStringRecord(rawWs.dependencies),
        optionalDependencies: toStringRecord(rawWs.optionalDependencies),
      };
    }
  }

  const packages: Record<string, LockfilePackageEntry> = {};
  if (isRecord(parsed.packages)) {
    for (const [pkgKey, rawEntry] of Object.entries(parsed.packages)) {
      if (!Array.isArray(rawEntry) || typeof rawEntry[0] !== "string") continue;
      const rawMeta = isRecord(rawEntry[2]) ? rawEntry[2] : {};
      packages[pkgKey] = {
        specifier: rawEntry[0],
        integrity: typeof rawEntry[3] === "string" ? rawEntry[3] : "",
        meta: {
          dependencies: toStringRecord(rawMeta.dependencies),
          optionalDependencies: toStringRecord(rawMeta.optionalDependencies),
          peerDependencies: toStringRecord(rawMeta.peerDependencies),
          optionalPeers: toStringArray(rawMeta.optionalPeers),
        },
      };
    }
  }

  return {
    workspaces,
    packages,
    patchedDependencies: toStringRecord(parsed.patchedDependencies),
  };
};

const splitPackageSegments = (packageKey: string): readonly string[] => {
  const parts = packageKey.split("/");
  const segments: string[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) continue;
    const next = parts[index + 1];
    if (part.startsWith("@") && next !== undefined) {
      segments.push(`${part}/${next}`);
      index += 1;
    } else {
      segments.push(part);
    }
  }
  return segments;
};

/**
 * Resolves the transitive production dependency closure of `apps/deskohub-mobile`
 * from a parsed `bun.lock`. Skips `devDependencies` and `optionalPeers` so
 * web-only / build-only packages (such as `next`, `playwright`, or codegen
 * tools) never pollute the native bundle closure.
 */
export const resolveMobileProductionClosure = (
  lock: ParsedBunLock
): ReadonlyMap<
  string,
  { readonly specifier: string; readonly integrity: string }
> => {
  const { workspaces, packages } = lock;
  const workspacePaths = new Set(Object.keys(workspaces).filter(Boolean));

  const resolveKey = (
    parentKey: string | undefined,
    dependency: string
  ): string | undefined => {
    if (parentKey !== undefined) {
      if (workspacePaths.has(parentKey)) {
        const byPath = `${parentKey}/${dependency}`;
        if (packages[byPath] !== undefined) return byPath;
        const wsName = workspaces[parentKey]?.name;
        if (wsName !== undefined) {
          const byName = `${wsName}/${dependency}`;
          if (packages[byName] !== undefined) return byName;
        }
        return packages[dependency] !== undefined ? dependency : undefined;
      }

      const segments = splitPackageSegments(parentKey);
      for (let length = segments.length; length > 0; length -= 1) {
        const candidate = `${segments.slice(0, length).join("/")}/${dependency}`;
        if (packages[candidate] !== undefined) return candidate;
      }
    }

    return packages[dependency] !== undefined ? dependency : undefined;
  };

  const visited = new Set<string>();
  const resolved = new Map<
    string,
    { readonly specifier: string; readonly integrity: string }
  >();
  const queue: string[] = [];

  const enqueueWorkspace = (workspacePath: string) => {
    const marker = `workspace:${workspacePath}`;
    if (visited.has(marker)) return;
    visited.add(marker);
    const workspace = workspaces[workspacePath];
    if (workspace === undefined) return;
    for (const dep of [
      ...Object.keys(workspace.dependencies ?? {}),
      ...Object.keys(workspace.optionalDependencies ?? {}),
    ]) {
      const key = resolveKey(workspacePath, dep);
      if (key !== undefined && !visited.has(key)) {
        queue.push(key);
      }
    }
  };

  enqueueWorkspace(MOBILE_WORKSPACE_PATH);

  while (queue.length > 0) {
    const key = queue.shift();
    if (key === undefined || visited.has(key)) continue;
    visited.add(key);

    const entry = packages[key];
    if (entry === undefined) continue;

    const workspaceMarkerIndex = entry.specifier.indexOf("@workspace:");
    if (workspaceMarkerIndex !== -1) {
      const wsPath = entry.specifier.slice(
        workspaceMarkerIndex + "@workspace:".length
      );
      enqueueWorkspace(wsPath);
      continue;
    }

    resolved.set(key, {
      specifier: entry.specifier,
      integrity: entry.integrity,
    });

    const optionalPeers = new Set(entry.meta.optionalPeers ?? []);
    const nextDeps = [
      ...Object.keys(entry.meta.dependencies ?? {}),
      ...Object.keys(entry.meta.optionalDependencies ?? {}),
      ...Object.keys(entry.meta.peerDependencies ?? {}).filter(
        (peer) => !optionalPeers.has(peer)
      ),
    ];

    for (const dep of nextDeps) {
      const nextKey = resolveKey(key, dep);
      if (nextKey !== undefined && !visited.has(nextKey)) {
        queue.push(nextKey);
      }
    }
  }

  return resolved;
};

const closureSpecifiers = (
  closure: ReadonlyMap<
    string,
    { readonly specifier: string; readonly integrity: string }
  >
): ReadonlySet<string> =>
  new Set(Array.from(closure.values(), ({ specifier }) => specifier));

const diffClosures = (
  before: ReadonlyMap<
    string,
    { readonly specifier: string; readonly integrity: string }
  >,
  after: ReadonlyMap<
    string,
    { readonly specifier: string; readonly integrity: string }
  >,
  beforePatched: Readonly<Record<string, string>>,
  afterPatched: Readonly<Record<string, string>>
): readonly string[] => {
  const changed: string[] = [];
  const allKeys = new Set([...before.keys(), ...after.keys()]);
  for (const key of allKeys) {
    const prev = before.get(key);
    const next = after.get(key);
    const prevPatch = prev ? beforePatched[prev.specifier] : undefined;
    const nextPatch = next ? afterPatched[next.specifier] : undefined;
    if (
      prev?.specifier !== next?.specifier ||
      prev?.integrity !== next?.integrity ||
      prevPatch !== nextPatch
    ) {
      changed.push(key);
    }
  }
  return changed.toSorted();
};

const matchingPatchedSpecsForFiles = (
  changedPatchFiles: readonly string[],
  patchedMaps: readonly Readonly<Record<string, string>>[],
  activeSpecs: ReadonlySet<string>
): readonly string[] => {
  const changedSet = new Set(changedPatchFiles);
  const matched = new Set<string>();
  for (const map of patchedMaps) {
    for (const [spec, patchPath] of Object.entries(map)) {
      if (changedSet.has(patchPath) && activeSpecs.has(spec)) {
        matched.add(`${spec} (${patchPath})`);
      }
    }
  }
  return [...matched].toSorted();
};

export const evaluateMobileOtaChange = ({
  changedFiles,
  beforeLockfile,
  afterLockfile,
  beforePatchedDependencies,
  afterPatchedDependencies,
}: MobileOtaChangeInput): MobileOtaDecision => {
  const directMatches = changedFiles
    .filter(isDirectMobileRuntimePath)
    .toSorted();
  if (directMatches.length > 0) {
    const sample = directMatches.slice(0, 3).join(", ");
    const suffix =
      directMatches.length > 3 ? ` (+${directMatches.length - 3} more)` : "";
    return {
      shouldPublish: true,
      reason: `mobile runtime files changed: ${sample}${suffix}`,
    };
  }

  const changedPatchFiles = changedFiles.filter((file) =>
    file.startsWith("patches/")
  );
  const lockChanged = changedFiles.includes("bun.lock");
  const rootManifestChanged = changedFiles.includes("package.json");

  if (!lockChanged && !rootManifestChanged && changedPatchFiles.length === 0) {
    return {
      shouldPublish: false,
      reason: "no mobile runtime files or dependencies changed",
    };
  }

  if (!beforeLockfile || !afterLockfile) {
    return {
      shouldPublish: true,
      reason: "lockfile baseline unavailable; publishing defensively",
    };
  }

  const beforeLock = parseBunLock(beforeLockfile);
  const afterLock = parseBunLock(afterLockfile);
  const beforeClosure = resolveMobileProductionClosure(beforeLock);
  const afterClosure = resolveMobileProductionClosure(afterLock);

  const beforePatched = {
    ...beforeLock.patchedDependencies,
    ...(beforePatchedDependencies ?? {}),
  };
  const afterPatched = {
    ...afterLock.patchedDependencies,
    ...(afterPatchedDependencies ?? {}),
  };

  if (lockChanged || rootManifestChanged) {
    const depChanges = diffClosures(
      beforeClosure,
      afterClosure,
      beforePatched,
      afterPatched
    );
    if (depChanges.length > 0) {
      const sample = depChanges.slice(0, 3).join(", ");
      const suffix =
        depChanges.length > 3 ? ` (+${depChanges.length - 3} more)` : "";
      return {
        shouldPublish: true,
        reason: `mobile production dependencies changed: ${sample}${suffix}`,
      };
    }
  }

  if (changedPatchFiles.length > 0) {
    const activeSpecs = new Set([
      ...closureSpecifiers(beforeClosure),
      ...closureSpecifiers(afterClosure),
    ]);
    const matchedPatches = matchingPatchedSpecsForFiles(
      changedPatchFiles,
      [beforePatched, afterPatched],
      activeSpecs
    );
    if (matchedPatches.length > 0) {
      return {
        shouldPublish: true,
        reason: `mobile dependency patch changed: ${matchedPatches.join(", ")}`,
      };
    }
  }

  return {
    shouldPublish: false,
    reason:
      "lockfile, root package.json, or patch changes do not affect mobile production dependencies",
  };
};

const readPatchedDependenciesAtRef = (
  ref: string
): Readonly<Record<string, string>> | null => {
  const raw = readGitFile(ref, "package.json");
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? toStringRecord(parsed.patchedDependencies) : null;
  } catch {
    return null;
  }
};

export const evaluateRangeAtGitRefs = (
  fromRef: string,
  toRef: string
): MobileOtaDecision => {
  const changedFiles = readChangedFiles(fromRef, toRef);
  const needsLock =
    changedFiles.includes("bun.lock") ||
    changedFiles.includes("package.json") ||
    changedFiles.some((file) => file.startsWith("patches/"));
  return evaluateMobileOtaChange({
    changedFiles,
    ...(needsLock
      ? {
          beforeLockfile: readGitFile(fromRef, "bun.lock"),
          afterLockfile: readGitFile(toRef, "bun.lock"),
          beforePatchedDependencies: readPatchedDependenciesAtRef(fromRef),
          afterPatchedDependencies: readPatchedDependenciesAtRef(toRef),
        }
      : {}),
  });
};
