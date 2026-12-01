// Copies the runtime dependencies the browser needs into dist/vendor/, where
// index.html's import map points.
//
// The app is plain ES modules loaded straight from dist/, with no bundler,
// so a bare import such as "@noble/hashes/blake3.js" means nothing to a
// browser on its own.  The PSI module (src/psi/) is the only code with such
// imports.  Rather than serve node_modules, or add a bundler for three
// packages, the exact files are copied next to the compiled output: dist/
// is already what a deploy publishes, so nothing else has to change.
//
// Run by `npm run build` and `npm test`, after tsc.

import { cpSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist", "vendor");

/** Copies every .js file under `from` to `to`, keeping the layout. */
function copyJs(from, to) {
  let n = 0;
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    if (statSync(src).isDirectory()) {
      if (name === "src" || name === "node_modules") continue;
      n += copyJs(src, join(to, name));
    } else if (name.endsWith(".js")) {
      mkdirSync(to, { recursive: true });
      cpSync(src, join(to, name));
      n++;
    }
  }
  return n;
}

rmSync(out, { recursive: true, force: true });
const nm = join(root, "node_modules");
let files = 0;
files += copyJs(join(nm, "@noble", "curves"), join(out, "@noble", "curves"));
files += copyJs(join(nm, "@noble", "hashes"), join(out, "@noble", "hashes"));

// libsodium ships one ES module per package, with its WebAssembly embedded.
mkdirSync(join(out, "libsodium"), { recursive: true });
for (const [pkg, file] of [
  ["libsodium-wrappers-sumo", "libsodium-wrappers.mjs"],
  ["libsodium-sumo", "libsodium-sumo.mjs"],
]) {
  cpSync(join(nm, pkg, "dist", "modules-sumo-esm", file),
         join(out, "libsodium", file));
  files++;
}

console.log(`[vendor] ${files} files into dist/vendor`);
