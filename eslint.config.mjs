import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Local parallel-agent worktrees are complete nested checkouts and must
    // not be linted as part of this repository's source tree.
    ".claude/**",
    "coverage/**",
    // Standalone demo-video tooling with its own deps and a CJS Electron entry.
    "demo/**",
    // Vendored third-party builds, checked in because the embedded widget is a
    // plain <script src> on a page Compass does not serve and so cannot import
    // from node_modules (see the header of public/vendor/html-to-image.js).
    //
    // These are published, minified artifacts pinned by a sha256 recorded in each
    // file and asserted by __tests__/embed-vendor-html-to-image.test.ts. Linting
    // them reports on code nobody here can act on: a minified bundle trips
    // no-this-alias and 51 no-unused-expressions warnings purely by virtue of
    // being minified, and the only honest fix would be editing bytes we promise
    // are byte-identical to the upstream release.
    //
    // Deliberately `public/vendor/**` and not `public/**`. public/embed/widget.js
    // is our own hand-written source and must stay linted — when it was first
    // added the linter caught 14 real unused-binding warnings in it, which is
    // exactly the value this ignore is scoped to preserve.
    "public/vendor/**",
  ]),
  // React 19's advisory rule flags several established state-reset and
  // browser-storage synchronization effects. Keep these visible without
  // making unrelated legacy debt block the repository check.
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "react-hooks/set-state-in-effect": "warn",
    },
  },
  // Every `new PrismaClient({ ... })` must carry the shared type argument
  // `Prisma.PrismaClientOptions`. Without it TypeScript infers a distinct options type per
  // call site and re-instantiates the entire 159-model client type for each one (~49 sites cost
  // roughly 37% of all types, ~25% of tsc time and ~1.3 GB of peak RSS). See the Compass doc
  // "Prisma type reduction for tsc and next build". Aliasing the import (`PrismaClient as X`,
  // `{ PrismaClient: X }`) is banned too, because a rename hides the constructor from this rule.
  // Clients that need typed `$on("query")` events cast at the `$on` call instead.
  {
    files: ["**/*.{ts,tsx,mts}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.type='Identifier'][callee.name='PrismaClient'][typeArguments=undefined][typeParameters=undefined]",
          message: "Bare `new PrismaClient(...)` rebuilds the whole Prisma client type at every call site and bloats tsc/next build memory. Write `new PrismaClient<Prisma.PrismaClientOptions>(...)` (import { Prisma } from \"@prisma/client\"). See the Compass doc \"Prisma type reduction for tsc and next build\".",
        },
        {
          selector: "NewExpression[callee.type='MemberExpression'][callee.property.name='PrismaClient'][typeArguments=undefined][typeParameters=undefined]",
          message: "Bare `new <ns>.PrismaClient(...)` rebuilds the whole Prisma client type at every call site. Add the type argument: `new <ns>.PrismaClient<Prisma.PrismaClientOptions>(...)`.",
        },
        {
          selector: "ImportSpecifier[imported.name='PrismaClient'][local.name!='PrismaClient']",
          message: "Do not alias PrismaClient: the guard that requires `new PrismaClient<Prisma.PrismaClientOptions>(...)` cannot see a renamed constructor. Import it as PrismaClient.",
        },
        {
          selector: "ObjectPattern > Property[key.name='PrismaClient'][value.type='Identifier'][value.name!='PrismaClient']",
          message: "Do not alias PrismaClient when destructuring (e.g. `{ PrismaClient: Client }`): the guard that requires `new PrismaClient<Prisma.PrismaClientOptions>(...)` cannot see a renamed constructor. Destructure it as PrismaClient.",
        },
      ],
    },
  },
  // Playwright fixtures use a callback named `use`; it is not a React hook.
  {
    files: ["e2e/**/*.ts"],
    rules: {
      "react-hooks/rules-of-hooks": "off",
    },
  },
  {
    files: ["seed-screenshots.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
]);

export default eslintConfig;
