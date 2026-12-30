import fs from "node:fs";

// Bun compile injects this at build time via --define
declare var FIXD_BUILD_VERSION: string | undefined;

export function getCurrentVersion(): string {
    // Bun compiled binary: use injected version constant
    if (typeof FIXD_BUILD_VERSION === "string" && FIXD_BUILD_VERSION.length > 0) {
        return FIXD_BUILD_VERSION;
    }

    const candidates = [
        new URL("../../package.json", import.meta.url),
        new URL("../../../package.json", import.meta.url),
    ];

    for (const pkgPath of candidates) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { version: string };
            return pkg.version;
        } catch {
            // Try the next location; source and dist have different depths.
        }
    }
    return "0.0.0";
}
