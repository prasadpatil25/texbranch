/**
 * Every suite in src/, several at a time.
 *
 *   node tools/test-all.mjs              # all of them
 *   node tools/test-all.mjs tex-xref zip # those whose name has one of the words
 *
 * The suites are standalone files that share nothing, so they run side by side:
 * one process each, at most four at once, since a few of them play the pages'
 * timers and a crowded machine would make those late. A suite that passes is one
 * line; one that fails is its whole output, which is what a run read in a log
 * on GitHub needs (.github/workflows/test.yml runs this).
 *
 * A suite counts as passed only when it exits 0 and says how many it passed: one
 * that ends early, its promises never settled, exits 0 having checked nothing.
 */

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const AT_ONCE = Math.min(4, availableParallelism());
const LIMIT_MS = 5 * 60_000;

const words = process.argv.slice(2);
const suites = readdirSync(join(ROOT, "src"))
  .filter((name) => /^test.*\.mjs$/.test(name))
  .filter((name) => !words.length || words.some((word) => name.includes(word)))
  .sort();
if (!suites.length) {
  console.error("no suite matches");
  process.exit(1);
}

function run(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [join("src", name)], { cwd: ROOT });
    let output = "";
    child.stdout.on("data", (bytes) => { output += bytes; });
    child.stderr.on("data", (bytes) => { output += bytes; });
    const timer = setTimeout(() => {
      output += `\nstopped after ${LIMIT_MS / 60_000} minutes`;
      child.kill();
    }, LIMIT_MS);
    child.on("error", (err) => { output += `\n${err.message}`; });
    child.on("close", (code) => {
      clearTimeout(timer);
      const said = [...output.matchAll(/(\d+) passed, (\d+) failed/g)].pop();
      resolve({
        name, output, code,
        ok: code === 0 && !!said && said[2] === "0",
        passed: said ? Number(said[1]) : 0,
        failed: said ? Number(said[2]) : 0,
        said: !!said,
        seconds: (Date.now() - started) / 1000,
      });
    });
  });
}

const started = Date.now();
const results = [];
const queue = [...suites];
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  while (queue.length) {
    const result = await run(queue.shift());
    results.push(result);
    const { name, ok, passed, seconds, output, code, said } = result;
    if (ok) {
      console.log(`ok    ${name}  ${passed}  ${seconds.toFixed(1)} s`);
    } else {
      console.log(`FAIL  ${name}  exit ${code}${said ? "" : ", no count printed"}`);
      console.log(output.trimEnd().replace(/\r\n/g, "\n").replace(/^/gm, "      "));
    }
  }
}));

const bad = results.filter((result) => !result.ok);
const sum = (key) => results.reduce((total, result) => total + result[key], 0);
console.log(`\n${results.length} suites, ${sum("passed")} passed, ${sum("failed")} failed, ` +
  `${((Date.now() - started) / 1000).toFixed(0)} s`);
if (bad.length) console.log(`failing: ${bad.map((result) => result.name).join(", ")}`);
process.exitCode = bad.length ? 1 : 0;
