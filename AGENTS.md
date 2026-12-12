# AGENTS

## Living guidance

Keep this file limited to rules that apply broadly across the repository. Store task-specific workflows and accumulated tips in the matching repository skill under `.agents/skills`, and load the relevant skill before doing that work. When developer feedback corrects durable guidance, update or create the matching skill; add a rule here only when it should apply to nearly every task.

If something in the project is surprising or unclear, alert the developer and name the sticking point before guessing.

## Always-on rules

- Deliver every new or changed feature with full functional parity across the web frontend, app frontend (native and PWA), MCP and CLI. Verify the complete user journey on each surface, especially web and app independently. Shared backend support alone does not establish parity. Preserve permissions, consent and release gates. Report any gap explicitly and keep it open unless the user approves a narrower scope. Follow the [Workspace feature inventory](.agents/skills/deskohub-repository/references/workspace-feature-parity.md) when planning, implementing and reviewing changes.
- Make heavy use of exploration and research subagents to make sure you are taking the correct approach.
- Prefer the optimal domain structure over preserving an existing layout by default. If current placement is awkward, refactor toward the better boundary rather than bending new code around the old shape.
- Do not leave genuinely generic utility functions as one-off helpers in the first file that needs them. Check shared utilities first; reuse or extend an existing helper, or place a new generic helper where future callers can share it.
- Name code for the role or concept callers use, not hidden implementation details. Avoid qualifiers such as `Prisma`, `ZodParsed`, `ServerFetched`, or `SortableResizable` unless they distinguish real alternatives at the boundary.
- Do not replace implementation-detail suffixes such as `Effect` or `Object` with a generic `Program` suffix. Distinguish operations by domain role or behavior. Keep a technology term when it names the operation's subject, as in `runWorkspaceEffect`; remove it only when it leaks an otherwise domain-named operation's implementation.
- Do not rename helpers scoped to test files as part of a production identifier scrub.
- For schema-backed values passed around as types, prefer Standard Schema V1 types over library-specific schema types. Do not expose Zod or Effect Schema details in names or public type shapes unless callers need that specific API.
- Never print or quote secrets, access codes, tokens, or sensitive production payloads. Load `$deskohub-workspace-operations` before production diagnostics.
- Preview environments and preview databases must never contain real PII; use synthetic data only. The exceptions are Better Auth login email, pending-verification email, short-lived rate-limit IP keys, passkey rows, including customer-written labels, customer AI-agent OAuth consent, client, and token rows, including hashed tokens and the encrypted refresh replay copy, administrator role grants, and the administrator login-email snapshots that administrator provenance records keep, which an ordinary protected production-derived Neon branch may inherit from production. These branches may also inherit a withdrawal’s confirmed name while either withdrawal email is pending. Preview fixtures and all Dotypos profile and reservation data stay synthetic; do not add a sanitizer or an alternate branch procedure.
- In this secondary worktree, `main` may already be checked out in the primary repository. After fetching, create the next feature branch directly from `origin/main` instead of trying to switch this worktree to `main`.
- Outside repository control metadata and generated release artifacts, keep Markdown outside `.agents/skills` limited to business-oriented product and policy specifications. Put implementation, architecture, setup, testing, diagnostic, and operational guidance in the matching repository skill.
- Write skill frontmatter descriptions as concise trigger phrases and search keywords for when the skill should be loaded, not as summaries of its instructions.
- Treat codebase-index results as discovery and evidence. Repository instructions remain authoritative; load the matching skill and read any reference it requires before acting.
- Before using the codebase index, check `index_status`. Run incremental `index_codebase` when the index is missing or stale, and run `index_health_check` for reported stale or orphaned data. Retry `INDEX_BUSY` later. Reserve `force: true` for a full rebuild the user explicitly requests.
