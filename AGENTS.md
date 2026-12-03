<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Testing policy

Optimize for regression signal and fast feedback, not raw test count.

- **No new per-migration static test files.** Do not add one-off `__tests__/*-migration.test.ts` files that regex-check SQL syntax, schema text, or manifest ordering for a single migration. Add reusable DDL and manifest invariants to `__tests__/prisma-migrations.test.ts` instead. Only add runtime backfill tests when a migration contains non-trivial application backfill logic, and retire one-off migration tests after the migration is verified in production.
- **No Tailwind-class or source-grep tests.** Do not write tests that call `readFileSync` to assert on source text, JSX wiring, or exact Tailwind utility classes (`flex-wrap`, `order-last`, `md:basis-auto`, etc.). Enforce UI-system rules through `pnpm ui:colors`, `pnpm ui:primitives`, `pnpm ui:layers`, or ESLint, and verify rendered layout/visual behavior in Playwright (`e2e/`).
- **Add cases to existing domain test files.** Extend the existing test file for the module or domain (`__tests__/lib/`, `__tests__/actions/`, `__tests__/components/`, `__tests__/tenant-isolation/`) instead of creating a new flat `__tests__/<pr-feature>.test.ts` file per PR.
- **Delete brittle tests on touch.** When a behavior-preserving refactor breaks a CSS-class assertion, source-text regex, or historical-migration check that does not protect user-visible behavior or a security/data invariant, delete the brittle assertion (or file) rather than updating it to mirror the refactor.
- **Keep fast and slow tiers distinct.**
  - **Fast tier (default, Node environment):** Pure logic, server actions, API routes, authz/tenant-isolation matrices, and contract invariants. Keep mocks minimal and avoid mounting React trees.
  - **Slow tier (use sparingly):** `@vitest-environment jsdom` component tests (only for real client state/interaction logic that cannot be tested as pure helpers — never for static markup or layout), `*.integration.test.ts` (real DB checks), and `e2e/functional` (full-stack user flows and layout).

