import { section, info, error } from "./lib/display.js";
import { getCurrentVersion } from "./lib/versionCheck.js";

// The npm package named "fixd" belongs to an unrelated project, so never look it up or install it.
export async function runUpdate(): Promise<void> {
    section("fixd update");
    info(`Current version: ${getCurrentVersion()}`);
    error("fixd cannot update itself. It is not published on npm, and the npm package named fixd is an unrelated project.");
    info("To update, run this in your clone of https://github.com/anujs101/fixd:");
    info("  git pull && npm install && npm run build");
    info("If you use a compiled binary, rebuild it with the command in the README.");
    process.exit(1);
}
