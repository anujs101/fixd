import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import javascriptChecker from "../../checkers/javascript/plugin.js";
import { BUNDLED_CHECKERS } from "../../checkers/index.js";
import { collectRepairContext } from "../../cli/lib/doctor-phases/repair-context.js";
import { normalizeChecks } from "../../cli/lib/verification.js";

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), "fixd-javascript-"))); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function check(files: Record<string, string | object>) {
    for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), typeof content === "string" ? content : JSON.stringify(content));
    }
    return javascriptChecker.check(root);
}
const clean = { status: "passed", errors: [], warnings: [] };

test("the checker ships in the compiled binary's list", () => {
    expect(BUNDLED_CHECKERS).toContain(javascriptChecker);
});

describe("syntax", () => {
    test.each([
        ["CommonJS", {}, 'const http = require("http");\nhttp.createServer((req, res) => { res.end("hi") }.listen(3000);\n', 2],
        ["ES modules", { type: "module" }, 'import http from "http";\nconst port = ;\n', 2],
    ])("a %s syntax error is located", async (_name, manifest, source, line) => {
        const result = await check({ "package.json": { name: "x", main: "index.js", ...manifest }, "index.js": source });
        expect(result).toMatchObject({ status: "failed", errors: [{ file: "index.js", code: "SYNTAX_ERROR", line }] });
        expect(result.errors[0].message).toMatch(/missing \)|Unexpected token/);
    });

    test.each<[string, Record<string, string | object>]>([
        ["a script with a shebang and a top-level return", { "package.json": { name: "x", bin: "./cli.js" }, "cli.js": "#!/usr/bin/env node\nif (!process.argv[2]) return;\n" }],
        ["an ES module without a type field", { "package.json": { name: "x" }, "index.js": 'import fs from "fs";\nawait fs.promises.stat(".");\nexport default 1;\n' }],
        ["mixed .mjs and .cjs", { "package.json": { name: "x", scripts: { start: "NODE_ENV=x node --enable-source-maps ./a.mjs && node b.cjs" } },
            "a.mjs": "await 1;\nexport {};\n", "b.cjs": "with ({}) {}\nmodule.exports = 1;\n" }],
        ["a nested manifest that changes the module type", { "package.json": { name: "x", type: "commonjs", exports: { import: "./esm/a.js" } }, "esm/package.json": { type: "module" }, "esm/a.js": "export default 1;\n" }],
        ["uncompiled sources beside a named entry", { "package.json": { name: "x", main: "lib/index.js", browser: "web.js", type: "commonjs" }, "lib/index.js": "", "src/index.js": "const a: number = 1;\n", "web.js": "export default 1;\n" }],
        ["JSX in .js files", { "package.json": { name: "x", dependencies: { react: "19" } }, "src/index.js": 'import App from "./App";\nexport default <App />;\n', "src/App.js": "export default () => <b>hi</b>;\n" }],
        ["a broken file that nothing loads", { "package.json": { name: "x", main: "index.js" }, "index.js": "module.exports = 1;\n", "test/fixtures/broken.js": "const = ;\n" }],
    ])("%s is healthy", async (_name, files) => {
        expect(await check(files)).toMatchObject(clean);
    });

    test("files are parsed without running them", async () => {
        const write = (name: string) => `fs.writeFileSync(${JSON.stringify(path.join(root, name))}, "");\n`;
        expect(await check({ "package.json": { name: "x", main: "a.cjs", module: "b.mjs" },
            "a.cjs": `const fs = require("fs");\n${write("ran-a")}`, "b.mjs": `import fs from "fs";\n${write("ran-b")}` })).toMatchObject(clean);
        expect((await readdir(root)).sort()).toEqual(["a.cjs", "b.mjs", "package.json"]);
    });

    test("a missing Node.js leaves syntax unchecked instead of blocking verification", async () => {
        vi.stubEnv("PATH", path.join(root, "empty"));
        expect(await check({ "package.json": { name: "x" }, "index.js": "const = ;\n" }))
            .toMatchObject({ status: "not-applicable", skipped: true, skipReason: expect.stringContaining("Node.js") });
    });
});

describe("imports", () => {
    test("a misspelled import names the importing line and the likely file", async () => {
        const files = { "package.json": { name: "x", type: "module", scripts: { start: "node index.js" } },
            "index.js": '// starts here\nimport { a } from "./utlis.js";\nconsole.log(a);\n', "utils.js": "export const a = 1;\n" };
        const result = await check(files);
        expect(result).toMatchObject({ status: "failed", passed: false, errors: [{ file: "index.js", line: 2, code: "MISSING_IMPORT",
            message: 'Cannot find "./utlis.js". Did you mean "./utils.js"?' }] });
        const context = collectRepairContext(root, normalizeChecks(root, "plugin", [result])).join("\n");
        expect(context).toContain("CURRENT CONTENT OF index.js");
        expect(context).toContain("CURRENT CONTENT OF utils.js");
        expect(await check({ "index.js": 'import { a } from "./utils.js";\nconsole.log(a);\n' })).toMatchObject(clean);
    });

    test("a Vite page is followed from index.html through extensionless imports", async () => {
        const files = { "package.json": { name: "x", type: "module", dependencies: { react: "19" }, devDependencies: { vite: "7" } },
            "index.html": '<div id="root"></div>\n<script type="module" src="/src/entry.jsx"></script>\n',
            "src/entry.jsx": 'import React from "react";\nimport {\n  App,\n} from "./Ap";\nimport "./app.css?inline";\n', "src/App.jsx": "export const App = () => <div />;\n", "src/app.css": "" };
        expect(await check(files)).toMatchObject({ status: "failed", errors: [{ file: "src/entry.jsx", line: 4, code: "MISSING_IMPORT" }] });
        expect(await check({ "src/entry.jsx": 'import { App } from "./App";\nimport "./app.css?inline";\n' })).toMatchObject(clean);
    });

    test("CommonJS requires are followed through directories and workspace packages", async () => {
        expect(await check({ "package.json": { name: "root", workspaces: ["packages/*"] },
            "packages/a/package.json": { name: "a", main: "lib" }, "packages/a/lib/index.js": 'const { x } = require("./deep");\nmodule.exports = x;\n',
            "packages/a/lib/deep/index.js": 'exports.x = require("../data.json");\nconst y = require("./gone");\n', "packages/a/lib/data.json": {} }))
            .toMatchObject({ status: "failed", errors: [{ file: "packages/a/lib/deep/index.js", line: 2 }] });
    });

    test.each<[string, string]>([
        ["an optional native module", 'let native;\ntry {\n  native = require("./build/Release/addon.node");\n} catch {}\ntry { require("./optional"); } catch {}\n'],
        ["a lazy require", 'exports.load = () => require("./plugins/none");\n'],
        ["text in comments, strings and templates", '/*\nimport x from "./no";\n*/\n// import y from "./no";\nconst code = `\nimport z from "./no";\nconst q = require("./no");\n`;\nmodule.exports = code;\n'],
        ["build output that has not been created", 'module.exports = require("./dist/index.js");\n'],
        ["a TypeScript source behind a .js path", 'const x = require("./typed.js");\n'],
        ["a path outside the project", 'const x = require("../../elsewhere");\n'],
        ["installed packages", 'const x = require("left-pad");\nconst y = require("#internal");\n'],
    ])("%s is not reported", async (_name, source) => {
        expect(await check({ "package.json": { name: "x", type: "commonjs" }, "index.js": source, "typed.ts": "" })).toMatchObject(clean);
    });

    test("a git-ignored file is treated as generated", async () => {
        execFileSync("git", ["init", "-q"], { cwd: root });
        expect(await check({ ".gitignore": "config.local.js\n", "package.json": { name: "x" }, "index.js": 'const c = require("./config.local.js");\n' })).toMatchObject(clean);
        expect(await check({ ".gitignore": "" })).toMatchObject({ status: "failed" });
    });
});

test.each<[string, Record<string, string | object>]>([
    ["no JavaScript entry point", { "go.mod": "module x\n" }],
    ["JavaScript that the TypeScript compiler already checks", { "package.json": { name: "x" }, "index.js": "const = ;\n", "tsconfig.json": '{ // comment\n "compilerOptions": { "allowJs": true } }' }],
    ["an unreadable manifest", { "package.json": "{ nope" }],
])("%s is not applicable", async (_name, files) => {
    expect(await check(files)).toMatchObject({ status: "not-applicable", skipped: true, errors: [] });
});
