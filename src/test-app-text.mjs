/**
 * What the pages say: no em dash in it.
 *
 * The app's words use commas, colons and parentheses instead, and new ones
 * crept back in with new messages. The pages and their scripts are read as
 * text, so a message no suite can reach (a boot that fails, a dialog) is
 * checked like the rest. Code that must match the character, in a title it
 * was given (src/tex/doi.js), and suites that feed it to a decoder keep it.
 *
 *   node src/test-app-text.mjs
 */

import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; return; }
  failed++;
  console.log(`  FAIL  ${name}${detail ? `  ${detail}` : ""}`);
}

const EM_DASH = new RegExp("\u2014|&mdash;|&#8212;|&#x2014;|\\\\u2014", "i");
const linesWith = (text) => text.split("\n").map((line, i) => (EM_DASH.test(line) ? i + 1 : 0)).filter(Boolean);

check("the check sees the character and its entities",
  linesWith("a\nb \u2014 c\nd &mdash; e\nf &#8212; g\nh \\u2014 i").join() === "2,3,4,5");
check("and leaves hyphens and en dashes alone", linesWith("a-b\n1\u20132\n--").length === 0);

const files = ["index.html", "net-sw.js", ...readdirSync(join(ROOT, "app")).filter((name) => /\.(?:js|html)$/.test(name)).map((name) => `app/${name}`)];
check("the pages are there to read", files.includes("app/tex.js") && files.includes("app/editor.html"), files.join());
const found = files.flatMap((name) => linesWith(readFileSync(join(ROOT, name), "utf8")).map((line) => `${name}:${line}`));
check("no page and no page's script has an em dash", found.length === 0, found.join(", "));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
