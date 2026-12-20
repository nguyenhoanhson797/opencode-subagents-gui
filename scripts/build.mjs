/**
 * Builds the server part (plain ESM for Node/Bun, with `tsc`) into `dist/`.
 *
 * The GUI part needs no build: OpenCode Desktop loads the `gui/` folder (Psychoscript,
 * `plugin.toml` + TypeScript source) directly and strips its types on load. That is the
 * package's `./gui-experimental` export.
 *
 * Output is staged in `.dist-staging` first and then moved over `dist/` one file at a
 * time, so a running app never sees a missing module.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const staging = path.join(root, ".dist-staging");
const output = path.join(root, "dist");

rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });

const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", staging], {
  cwd: root,
  stdio: "inherit",
});

/** Moves the staged files over `dist/`, replacing each one in place. */
const published = new Set();

function publish(from, to, prefix = "") {
  mkdirSync(to, { recursive: true });
  // A module that others import goes in before the ones that import it: `index.js` last.
  const rank = (entry) => (entry.name === "index.js" ? 2 : entry.isDirectory() ? 1 : 0);
  const entries = readdirSync(from, { withFileTypes: true }).sort(
    (a, b) =>
      rank(a) - rank(b) || a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      publish(source, target, relative);
      continue;
    }
    published.add(relative);
    try {
      renameSync(source, target);
    } catch {
      // A file the app holds open: copy over it, then drop the staged copy.
      copyFileSync(source, target);
      rmSync(source, { force: true });
    }
  }
}

/** Drops a file a previous build left behind, so `dist/` holds exactly this build. */
function prune(directory, prefix = "") {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      prune(target, relative);
      continue;
    }
    if (!published.has(relative)) rmSync(target, { force: true });
  }
}

publish(staging, output);
prune(output);
rmSync(staging, { recursive: true, force: true });
