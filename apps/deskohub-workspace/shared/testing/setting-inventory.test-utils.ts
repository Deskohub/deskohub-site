import {
  type DeclarationGraph,
  moduleOf,
  wholeModule,
} from "./declaration-graph.test-utils";

/** Settings that only the listed modules may lead to. */
export interface ListedSettings {
  readonly settings: readonly string[];
  readonly code: readonly string[];
}

export interface SettingGraph {
  /** Where the deployed application starts. */
  readonly starts: readonly string[];
  /** What each declaration leads to. */
  readonly leadsTo: ReadonlyMap<string, readonly string[]>;
  /** The settings each declaration reads itself. */
  readonly reads: ReadonlyMap<string, readonly string[]>;
  /**
   * Declarations whose work doesn't run here in production, so nothing else
   * they lead to counts. A setting their own module reads still does.
   */
  readonly runsElsewhere: (declaration: string) => boolean;
  /** Whether a module belongs to the application rather than a package. */
  readonly isOwn: (path: string) => boolean;
}

/** One setting a module may lead to. */
type Listing = { readonly path: string; readonly setting: string };

const reach = (
  starts: Iterable<string>,
  next: (declaration: string) => Iterable<string>
) => {
  const reached = new Set(starts);
  for (const declaration of reached) {
    for (const following of next(declaration)) reached.add(following);
  }
  return reached;
};

/** What marks a function whose result the production build may prepare. */
const cacheDirectives = ["use cache", "use cache: remote"];

/**
 * Says which settings the declarations of `code` read and where each leads in
 * production. A running deployment never takes the branches `code` skipped.
 * The build does: it has no transport setting, and it calls cached functions
 * to prerender pages.
 */
export const settingGraph = (
  code: DeclarationGraph,
  {
    declares,
    isOwn,
    settingsNamed,
    starts,
    worksElsewhere,
  }: {
    /** Modules that declare or list settings rather than use them. */
    readonly declares: ReadonlySet<string>;
    readonly isOwn: SettingGraph["isOwn"];
    /** The settings a name in code stands for: itself, or a whole group. */
    readonly settingsNamed: ReadonlyMap<string, readonly string[]>;
    readonly starts: readonly string[];
    /** Modules whose work doesn't run here in production. */
    readonly worksElsewhere: ReadonlySet<string>;
  }
): SettingGraph => {
  const runsElsewhere = (declaration: string) =>
    worksElsewhere.has(moduleOf(declaration));
  const built = reach(
    [...code.names].flatMap(([declaration, names]) =>
      cacheDirectives.some((directive) => names.has(directive))
        ? [declaration]
        : []
    ),
    (declaration) =>
      runsElsewhere(declaration) ? [] : (code.leadsTo.get(declaration) ?? [])
  );
  const using = [...code.names].filter(
    ([declaration]) => !declares.has(moduleOf(declaration))
  );
  return {
    isOwn,
    leadsTo: new Map(
      using.map(([declaration]) => [
        declaration,
        (built.has(declaration) ? code.leadsTo : code.keptLeadsTo).get(
          declaration
        ) ?? [],
      ])
    ),
    reads: new Map(
      using.map(([declaration, names]) => [
        declaration,
        [
          ...new Set(
            [...names].flatMap((name) => settingsNamed.get(name) ?? [])
          ),
        ],
      ])
    ),
    runsElsewhere,
    starts: starts.map(wholeModule),
  };
};

/** What leads to each declaration, the other way around from `leadsTo`. */
const ledToBy = (leadsTo: SettingGraph["leadsTo"]) => {
  const importers = new Map<string, string[]>();
  for (const [declaration, following] of leadsTo) {
    for (const next of following) {
      const known = importers.get(next);
      if (known) known.push(declaration);
      else importers.set(next, [declaration]);
    }
  }
  return importers;
};

/** Finds the modules that lead to a setting, past the ones allowed to. */
const settingReaders = ({
  isOwn,
  leadsTo,
  reads,
  runsElsewhere,
  starts,
}: SettingGraph) => {
  const importers = ledToBy(leadsTo);
  const loaded = reach(starts, (declaration) => leadsTo.get(declaration) ?? []);

  return (setting: string, allowed: ReadonlySet<string>) => {
    const isAllowed = (declaration: string) =>
      allowed.has(moduleOf(declaration));
    const readers = new Set(
      [...reads].flatMap(([declaration, settings]) =>
        settings.includes(setting) &&
        loaded.has(declaration) &&
        !isAllowed(declaration)
          ? [declaration]
          : []
      )
    );
    const leading = reach(readers, (declaration) =>
      (importers.get(declaration) ?? []).filter(
        (importer) => !isAllowed(importer) && !runsElsewhere(importer)
      )
    );
    const reached = reach(
      starts.filter((start) => leading.has(start)),
      (declaration) =>
        (leadsTo.get(declaration) ?? []).filter((next) => leading.has(next))
    );
    const usesPackageReader = (declaration: string) =>
      leadsTo
        .get(declaration)
        ?.some((next) => reached.has(next) && !isOwn(moduleOf(next))) === true;
    return new Set(
      [...readers, ...[...reached].filter(usesPackageReader)]
        .map(moduleOf)
        .filter(isOwn)
    );
  };
};

const listings = (listed: readonly ListedSettings[]): readonly Listing[] =>
  listed.flatMap(({ code, settings }) =>
    code.flatMap((path) => settings.map((setting) => ({ path, setting })))
  );

const allowedFor = (setting: string, entries: readonly Listing[]) =>
  new Set(
    entries.flatMap((entry) => (entry.setting === setting ? [entry.path] : []))
  );

const describe = ({ path, setting }: Listing) => `${path}: ${setting}`;

const settingsRead = ({ reads }: SettingGraph) => [
  ...new Set([...reads.values()].flat()),
];

/**
 * The application modules that lead to a setting nobody listed for them, as
 * `module: SETTING`. A module leads to a setting when it reads it, or uses
 * package code that does. Following a path stops at a listed module, so a
 * module that only calls a listed one needs no entry of its own.
 */
export const unlistedSettings = (
  graph: SettingGraph,
  listed: readonly ListedSettings[]
) => {
  const readersOf = settingReaders(graph);
  const entries = listings(listed);
  return settingsRead(graph)
    .flatMap((setting) =>
      [...readersOf(setting, allowedFor(setting, entries))].map((path) =>
        describe({ path, setting })
      )
    )
    .sort();
};

/** Whether `unlistedSettings` would name anything; it stops at the first. */
export const hasUnlistedSetting = (
  graph: SettingGraph,
  listed: readonly ListedSettings[]
) => {
  const readersOf = settingReaders(graph);
  const entries = listings(listed);
  return settingsRead(graph).some(
    (setting) => readersOf(setting, allowedFor(setting, entries)).size > 0
  );
};

/**
 * What `listed` says that the code no longer shows, by the first module of its
 * entry: a module, or a setting, that the entry could drop without leaving an
 * unlisted setting. Two modules can each cover for the other, so drop one and
 * ask again.
 */
export const staleSettings = (
  graph: SettingGraph,
  listed: readonly ListedSettings[]
) => {
  const readersOf = settingReaders(graph);
  return listed
    .flatMap(({ code, settings }, index) => {
      const others = listings(listed.filter((_, at) => at !== index));
      /** Whether the entry needs `setting` when only `kept` of it lists it. */
      const misses = (setting: string, kept: readonly string[]) =>
        readersOf(setting, new Set([...allowedFor(setting, others), ...kept]))
          .size > 0;
      const staleCode = code.filter(
        (path) =>
          !settings.some((setting) =>
            misses(
              setting,
              code.filter((other) => other !== path)
            )
          )
      );
      const staleNames = settings.filter((setting) => !misses(setting, []));
      return [...staleCode, ...staleNames].map((name) => `${code[0]}: ${name}`);
    })
    .sort();
};
