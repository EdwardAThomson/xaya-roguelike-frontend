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
// A web worker, though, sees no import map.  The PSI worker (dist/psi/
// worker.js) imports the same modules the page does, so after copying, the
// bare package specifiers are rewritten to relative paths, in the vendored
// files and in dist/psi/ alike.  Both then load with or without the map; the
// map stays for a dist/psi/ that plain `tsc` has just rewritten back.
//
// Run by `npm run build` and `npm test`, after tsc.

import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync }
  from "node:fs";
import { dirname, join, relative, sep } from "node:path";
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

// ---------------------------------------------------------------------------
// Bare specifiers to relative paths (see the top of this file).

/** Where each bare specifier the PSI code uses lives under dist/vendor. */
function vendorPath(spec) {
  for (const pkg of ["@noble/curves/", "@noble/hashes/"])
    if (spec.startsWith(pkg)) return join(out, spec);
  if (spec === "libsodium-wrappers-sumo") return join(out, "libsodium", "libsodium-wrappers.mjs");
  if (spec === "libsodium-sumo") return join(out, "libsodium", "libsodium-sumo.mjs");
  return null;
}

// A quoted string that is exactly one of those specifiers.  They only ever
// appear as import specifiers (backend.ts names libsodium through a
// variable, so that string is caught here too).
const BARE = /(["'])(@noble\/(?:curves|hashes)\/[A-Za-z0-9_./-]+|libsodium-wrappers-sumo|libsodium-sumo)\1/g;

function rewrite(file) {
  const src = readFileSync(file, "utf8");
  let n = 0;
  const outSrc = src.replace(BARE, (whole, q, spec) => {
    const target = vendorPath(spec);
    if (!target) return whole;
    let rel = relative(dirname(file), target).split(sep).join("/");
    if (!rel.startsWith(".")) rel = "./" + rel;
    n++;
    return q + rel + q;
  });
  if (n > 0) writeFileSync(file, outSrc);
  return n;
}

function rewriteTree(dir) {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) n += rewriteTree(p);
    else if (name.endsWith(".js") || name.endsWith(".mjs")) n += rewrite(p);
  }
  return n;
}

const specs = rewriteTree(out) + rewriteTree(join(root, "dist", "psi"));
console.log(`[vendor] ${specs} package imports made relative`);

