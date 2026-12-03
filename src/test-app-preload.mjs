// The pages' module preloads, checked against their import graphs.
//
// There is no bundler: a page's modules are fetched as the browser finds
// them, each level of imports only once the level above it has downloaded
// and been parsed. editor.html's scripts import some fifty modules
// directly, and those import the rest -- the hosts' adapters, CodeMirror's
// own packages, the xz decoder two levels further down -- so a cold open
// waited out a round trip a level. Each module two or more levels below a
// page's own scripts is named in the page as <link rel="modulepreload">,
// fetched with the page itself. This suite reads every page's graph the
// way the browser does (relative imports, and bare ones through the page's
// import map), and fails when a page's list and its graph disagree: an
// import added deeper down without its line, or a line for a module the
// page no longer loads. A failure prints the lines the page should have.
//
// Run with: node src/test-app-preload.mjs

import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const slash = (p) => p.split("\\").join("/");

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}

// Static imports and re-exports, and side-effect imports; never import().
const STATIC = /(?:^|\n)[ \t]*(?:import|export)\s[^;]*?\sfrom\s*["']([^"']+)["']|(?:^|\n)[ \t]*import\s*["']([^"']+)["']/g;

/** Each module of a page's graph and its depth: the page's own scripts are 1. */
export function graphOf(page) {
  const html = readFileSync(page, "utf8");
  const dir = dirname(page);
  const mapText = (/<script type="importmap">([\s\S]*?)<\/script>/.exec(html) || [])[1];
  const imports = mapText ? JSON.parse(mapText).imports || {} : {};
  const entries = [...html.matchAll(/<script type="module" src="([^"]+)"><\/script>/g)].map((m) => resolve(dir, m[1]));
  const depth = new Map();
  const missing = [];
  const queue = entries.map((file) => [file, 1]);
  while (queue.length) {
    const [file, d] = queue.shift();
    if (depth.has(file) && depth.get(file) <= d) continue;
    if (!existsSync(file)) { missing.push(file); continue; }
    depth.set(file, d);
    for (const m of readFileSync(file, "utf8").matchAll(STATIC)) {
      const spec = m[1] || m[2];
      const target = spec.startsWith(".") ? resolve(dirname(file), spec)
        : imports[spec] ? resolve(dir, imports[spec]) : null;
      if (target) queue.push([target, d + 1]);
    }
  }
  const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => resolve(dir, m[1]));
  return { dir, depth, missing, preloads };
}

for (const name of ["app/editor.html", "app/projects.html"]) {
  console.log(name);
  const { dir, depth, missing, preloads } = graphOf(resolve(ROOT, name));
  const deep = [...depth].filter(([, d]) => d >= 3).map(([file]) => file).sort();
  const listed = [...new Set(preloads)].sort();
  const show = (files) => files.map((f) => slash(relative(dir, f))).join(", ");
  check("every module it imports is there", missing.length === 0, show(missing));
  check("every preload is a module of its graph, two or more levels down",
    listed.every((f) => deep.includes(f)), show(listed.filter((f) => !deep.includes(f))));
  const unlisted = deep.filter((f) => !listed.includes(f));
  check("every module two or more levels down is preloaded", unlisted.length === 0,
    unlisted.length ? `add: ${unlisted.map((f) => `<link rel="modulepreload" href="${slash(relative(dir, f))}">`).join(" ")}` : "");
  check("no line twice", preloads.length === listed.length);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures:\n  " + failures.join("\n  ")); process.exit(1); }
