import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import dependenciesChecker from "../../checkers/dependencies/plugin.js";
import packageJsonChecker from "../../checkers/package-json/plugin.js";
import { discoverStack } from "../../cli/lib/discovery.js";
import { declaredDependencies, registryPackageForImport } from "../../cli/lib/package-tools.js";
import { cleanupDir, makeTmpDir } from "../helpers.js";

let root: string;
beforeEach(() => { root = makeTmpDir(); });
afterEach(() => cleanupDir(root));

function writeManifest(manifest: object, project = root) {
  writeFileSync(path.join(project, "package.json"), JSON.stringify(manifest));
}

test("non-Node projects can verify cleanly without a package manifest", async () => {
  writeFileSync(path.join(root, "go.mod"), "module example.org/fixture\n");
  expect(await packageJsonChecker.check(root)).toMatchObject({ status: "not-applicable", errors: [] });

  writeFileSync(path.join(root, "package-lock.json"), "{}");
  expect(await packageJsonChecker.check(root)).toMatchObject({ passed: false, errors: [{ code: "MISSING_PACKAGE_JSON" }] });
});

test("command arguments, script names, scoped tools, and similar executable names do not imply a dependency", async () => {
  writeManifest({
    scripts: {
      test: "vitest run",
      "vite:docs": 'echo "vite && prisma" && echo vite > prisma',
      "prisma:docs": "node tools/prisma.js --plugin=@scope/vite/plugin",
      examples: "prisma-client generate; vitepress build; npm run vite; npx --package @scope/tools -- prisma",
      oneOff: "npx vite@6; pnpm dlx prisma; bunx vite",
    },
    devDependencies: { vitest: "~5.1.0", "@prisma/adapter-pg": "^6.0.0", "@scope/vite": "^1.0.0" },
  });
  expect(await dependenciesChecker.check(root)).toMatchObject({ passed: true, errors: [], warnings: [{ code: "NO_LOCKFILE" }] });
  const { signals } = discoverStack(root);
  expect(signals.Vitest).toBeDefined();
  expect(signals.Vite).toBeUndefined();
  expect(signals.Prisma).toBeUndefined();
});

test("recognizes real tool invocations in command chains and local exec wrappers", async () => {
  writeManifest({
    scripts: {
      build: 'echo vite && MODE="vite development" cross-env DEBUG=on "vite" build > log.txt && pnpm exec prisma generate',
      migrate: "npx --no-install prisma migrate dev",
      local: "./node_modules/.bin/vite build",
    },
    dependencies: { "@prisma/client": "^6", "prisma-tools": "npm:@scope/prisma-tools@^2" },
  });
  const errors = (await dependenciesChecker.check(root)).errors;
  expect(errors.map(error => error.message)).toEqual([
    'Script "build" uses vite but it\'s not in dependencies',
    'Script "build" uses prisma but it\'s not in dependencies',
    'Script "migrate" uses prisma but it\'s not in dependencies',
    'Script "local" uses vite but it\'s not in dependencies',
  ]);
  const { signals } = discoverStack(root);
  expect(signals.Vite.evidence).toContain('"build" script uses vite');
});

test.each([
  { devDependencies: { bundler: "npm:vite@^6", dbTool: "workspace:prisma@*" } },
  { optionalDependencies: { vite: "file:../tooling/vite" }, peerDependencies: { prisma: "^6" } },
  { dependencies: { vite: "workspace:../vite", prisma: "link:../prisma" } },
])("declared tools remain valid through aliases and package-manager specs", async declarations => {
  writeManifest({ scripts: { build: "npm exec -- vite build && prisma generate" }, ...declarations });
  expect(await dependenciesChecker.check(root)).toMatchObject({ passed: true, errors: [] });
});

test("stack discovery uses the target package identity of a declared alias", () => {
  writeManifest({ devDependencies: { vite: "npm:webpack@^5", tool: "workspace:prisma@*" } });
  const { signals } = discoverStack(root);
  expect(signals.Webpack).toBeDefined();
  expect(signals.Prisma).toBeDefined();
  expect(signals.Vite).toBeUndefined();
});

test.each([
  ["index.js", false], ["index.cjs", false], ["index.d.ts", false], ["index.test-d.ts", false],
  ["index.ts", true], ["index.tsx", true], ["index.mts", true], ["index.cts", true],
])("stack discovery determines TypeScript from the source file type (%s)", (filename, typescript) => {
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "src", filename), "");
  expect(Boolean(discoverStack(root).signals.TypeScript)).toBe(typescript);
});

test("recognizes an exact binary installed at the workspace root", async () => {
  const member = path.join(root, "apps", "web");
  const bins = path.join(root, "node_modules", ".bin");
  mkdirSync(member, { recursive: true });
  mkdirSync(bins, { recursive: true });
  writeManifest({ workspaces: ["apps/*"] });
  writeManifest({ scripts: { build: "vite build && prisma generate" } }, member);
  writeFileSync(path.join(bins, "vite"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(path.join(bins, "prisma-helper"), "#!/bin/sh\n", { mode: 0o755 });
  expect((await dependenciesChecker.check(member)).errors).toMatchObject([{ raw: "MISSING_DEP: prisma" }]);
});

test("keeps scoped package roots, import subpaths, aliases, and non-registry dependencies distinct", () => {
  const dependencies = declaredDependencies({ dependencies: {
    lodash: "^4", "@scope/util": "~1", compat: "npm:@scope/util@^1",
    "@local/shared": "workspace:*", sibling: "workspace:../sibling",
    linked: "file:../linked", catalogued: "catalog:",
  } });
  expect(registryPackageForImport("lodash/debounce", dependencies)).toBe("lodash");
  expect(registryPackageForImport("@scope/util/dist/feature", dependencies)).toBe("@scope/util");
  for (const name of ["compat/subpath", "@local/shared/feature", "sibling", "linked", "catalogued", "#internal", "@/local", "./local", "node:fs", "fs/promises"]) {
    expect(registryPackageForImport(name, dependencies)).toBeUndefined();
  }
});
