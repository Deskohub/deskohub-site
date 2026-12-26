# Message catalogs

## Inlang projects

| Project | Settings | Catalogs | Import |
| --- | --- | --- | --- |
| Workspace customer | `packages/i18n/project.inlang/settings.json` | `packages/i18n/messages/workspace/<locale>.json` | `m` from `@/features/i18n`; in `shared/**` (which may not import `features`, per `lint/design-system-one-way-imports.grit`) and outside the app, `@deskohub/i18n/paraglide/messages` |
| Workspace administration | `packages/i18n/administration/project.inlang/settings.json` | `packages/i18n/administration/messages/<area>/<locale>.json`, one `pathPattern` per area | `m` from `@/features/administration/i18n` (app) or `@deskohub/i18n/administration/paraglide/messages` (packages) |
| Mobile | `apps/deskohub-mobile/project.inlang/settings.json` | `apps/deskohub-mobile/messages/<locale>.json` (every registry locale) | see `deskohub-mobile` |
| Shared reservation messages | Workspace customer and mobile settings | `packages/i18n/messages/reservations/<locale>.json` | each app's existing `m` export |

Other Workspace paths are relative to `apps/deskohub-workspace`. The customer project lives in `packages/i18n` so packages and the Cloud Run API, whose pruned Docker build has no Workspace app, can compile and import customer copy. Its generated output is `packages/i18n/src/paraglide/`; the administration output is `paraglide/` beside its messages. Both are gitignored and compiled as locale modules, and both projects serve every registry locale.

## Format

- Each catalog is one JSON object of flat root keys, in the same order as `cs-CZ`. Within one locale, keys are unique across all of a project's catalogs. Administration keys start with their area in camelCase.
- A plain message is a string. Placeholders are `{name}`, keep their exact name, and are never translated. A literal brace is escaped with a backslash, written `\\{` and `\\}` inside the JSON string; Paraglide renders `"Use \\{name\\}"` as `Use {name}`.
- A message with variants is a one-element array holding `declarations`, `selectors`, and `match`. Translations keep the declarations and selectors exactly as in `cs-CZ`.

### Plurals

```json
"reservationMeetingRoomDurationHours": [
  {
    "declarations": ["input count", "local countPlural = count: plural"],
    "selectors": ["countPlural"],
    "match": {
      "countPlural=one": "{count} hodina",
      "countPlural=few": "{count} hodiny",
      "countPlural=other": "{count} hodin"
    }
  }
]
```

Each locale's catalog carries its own CLDR cardinal plural categories, not the Czech ones (a few English administration messages also select on ordinal categories such as `two`):

| Locale | Match keys |
| --- | --- |
| `cs-CZ` | `one`, `few`, `other` |
| `sk-SK` | `one`, `few`, `many`, `other` (`many` is for fractional counts) |
| `uk-UA` | `one`, `few`, `many`, `other` (`other` is for fractional counts) |
| `de-DE`, `en-US` | `one`, `other` |
| `hi-IN` | `one` (0 and 1), `other` |
| `vi-VN` | `other` only |

A catch-all `*` key (`countPlural=*`) appears where the source uses one; keep it. Group a count's digits with Inlang's `number` function (`local formattedCount = count: number`) rather than formatting in code. In the Workspace no test checks plural categories: the parity check in [translation-workflow.md](translation-workflow.md#parity-check) does. The mobile `src/i18n/message-catalogs.test.ts` checks that each plural message covers every category a whole count selects in its locale and no category the locale lacks.

### Selects

A select is a selector on an input with fixed values, such as `"side=before"` and `"side=*"` in the administration `email-automation-flow` catalog. Translations keep the Czech match keys verbatim, translating only the values. A message that combines a select with a plural (`"side=before, countPlural=one"`) needs one key for every combination of the select values and the locale's plural categories.

## Compiling

Compile after every catalog edit:

- From the repository root, `bun turbo i18n:compile --filter=deskohub-workspace` compiles both Workspace projects (the app's script-less `i18n:compile` task depends on `@deskohub/i18n#i18n:compile`, which depends on `i18n:compile:administration`). Packages reach both compiles through `^i18n:compile` in the root `build`, `typecheck`, and `test` tasks.
- `bun run i18n:compile` inside `packages/i18n` compiles the customer project; `bun run i18n:compile:administration` there compiles the administration one.
- Mobile compiles with `bun run i18n:compile` in `apps/deskohub-mobile`.

`bun run dev` in Workspace, Portal, Boardgame Bar, or mobile compiles the catalogs with Paraglide before starting the app and its i18n watchers. Workspace compiles both the customer and administration projects. Direct `bun test` and `typecheck` commands read the generated output on disk. Stale output makes tests use old copy, and missing output fails module resolution. `build:compile`, `lint:knip`, and `test:e2e` depend on the Turbo compile task.

## Message tests

- `packages/i18n/src/message-modules.test.ts` and `packages/i18n/src/administration/message-modules.test.ts`: the generated output has one module per locale, and one sample message renders in every locale (falling back to the base).
- `packages/i18n/src/inlang-project.test.ts` and its administration twin: the settings match the registry ([architecture](architecture.md#drift-tests)).
- `features/administration/i18n/administration-message-leaks.test.ts` (unit) and `administration-messages.build.test.ts` (production build output): administration copy stays out of customer chunks. See [administration localization](../../deskohub-workspace-administration/references/localization.md#build-output-check).
- `packages/i18n/src/app-website-copy.repository-wide.test.ts`: an app message whose English is also a website message's uses that message's translations in every locale. The app follows the website: when it fails, copy the website's translations into `apps/deskohub-mobile/messages`. If the English is the same but the meaning isn't, list the app key in the test's `differentMeaning` with the reason. Changing website copy can fail it too. CI runs it uncached on every pull request; run it alone with `bun test ./packages/i18n/src/app-website-copy.repository-wide.test.ts`.

None of them checks key parity, order, placeholders, plural categories, or select keys across catalogs, so a translation needs the parity check. Run the `packages/i18n` tests with `bun run test` there, and the Workspace ones inside `apps/deskohub-workspace` with `bun run test ./<path>...`, which adds the Workspace preload. Keep the `./`: a bare name is a substring filter, so `vercel.test.ts` also runs `e2e/integrations/vercel.test.ts`.
