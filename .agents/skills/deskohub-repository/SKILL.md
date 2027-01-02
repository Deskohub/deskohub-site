---
name: deskohub-repository
description: Deskohub feature parity, web, app, MCP, CLI, ports and adapters, monorepo commands, Bun, Turbo tasks, TypeScript toolchain, Next.js upgrades, patched dependencies, generated clients, branch integration, merge conflicts, lockfile reconciliation, env files, portal deployment skipping, Vercel unaffected-project skipping, agent-skills workspace package, test placement, test coverage, Istanbul, coverage-final.json, visual-crap, CRAP score, lint rules, Grit plugins, CI shards, GitHub Actions, app and package boundaries, Cloudinary gallery, Admin API quota.
---

# Deskohub repository

Read the reference that matches the change:

- For every feature change, trace the use case across web, app, MCP and CLI in the [feature inventory](references/workspace-feature-parity.md). Update affected rows and verify each adapter before reporting completion.
- Commands, Turbo tasks, Workspace and portal Vercel builds, toolchain, Next.js upgrades, patched dependencies, generated assets, branch integration and merge conflicts, env files, and the website's and backend's settings: [references/development.md](references/development.md).
- Test placement, test helpers, test coverage, lint guards and Grit plugins, subprocesses, CI, and GitHub Actions: [references/testing-and-ci.md](references/testing-and-ci.md).
- App, package, feature, shared-module, and import boundaries: [references/architecture.md](references/architecture.md).
- The Expo mobile app (`apps/deskohub-mobile`): layout, dev builds, emulator runs and the `/app/` web export in the `deskohub-mobile` skill; tags, APK releases and OTA updates in the `deskohub-mobile-release` skill.
- Gallery lists from `@deskohub/cloudinary`, URL signing and span redaction, and the Admin API quota: [references/cloudinary-gallery-source.md](references/cloudinary-gallery-source.md).
