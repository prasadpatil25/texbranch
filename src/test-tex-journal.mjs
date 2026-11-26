// Tests for the browser copy of edits the branch does not have yet
// (src/tex/journal.js).
//
// Why this suite exists: between an editor save and a project commit the
// edit lives only in the tab's emulator memory, and a crashed or killed tab
// lost it. The journal's rules are what make its offer at the next boot
// safe: it offers only what neither the disk nor the branch has, it never
// drops bytes newer than the commit that settles it, it never brings back a
// file the user deleted, and one branch's entries never reach another's boot.
//
// Run with: node src/test-tex-journal.mjs

import { EditJournal, memoryJournalStore, JOURNAL_MAX_AGE_MS } from "./tex/journal.js";
import { blobId } from "./core/objectid.js";

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log("  PASS  " + name); }
  else { failed++; failures.push(name); console.log("  FAIL  " + name + (detail ? "   [" + detail + "]" : "")); }
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
        `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const A = "https://api.github.com/o/r#18";
const B = "https://api.github.com/o/r#19";

console.log("\na save is recorded, and a boot offers what the disk lacks");
{
  const store = memoryJournalStore();
  const journal = new EditJournal(store);
  journal.record(A, "main.tex", enc.encode("edited\n"));
  journal.record(A, "intro.tex", enc.encode("also edited\n"));
  // The disk came back from the branch with the older main.tex and the newer intro.tex.
  const offered = await journal.recover(A, new Map([
    ["main.tex", enc.encode("original\n")],
    ["intro.tex", enc.encode("also edited\n")]
  ]));
  eq("only the edit the disk does not hold is offered", offered.map((e) => e.path), ["main.tex"]);
  eq("with its bytes", dec.decode(offered[0].bytes), "edited\n");
  eq("the one the disk holds is dropped", [...store.map.values()].map((e) => e.path), ["main.tex"]);
  const again = await journal.recover(A, new Map([["main.tex", enc.encode("edited\n")]]));
  eq("once the disk has it, nothing is offered", again.length, 0);
  eq("and the journal is empty", store.map.size, 0);
}

console.log("\na file the disk lacks altogether is offered");
{
  const journal = new EditJournal(memoryJournalStore());
  journal.record(A, "chapters/new.tex", enc.encode("x"));
  const offered = await journal.recover(A, new Map());
  eq("a file made and lost with the tab", offered.map((e) => e.path), ["chapters/new.tex"]);
}

console.log("\na project commit settles what it carried and nothing newer");
{
  const store = memoryJournalStore();
  const journal = new EditJournal(store);
  const v1 = enc.encode("v1");
  const v2 = enc.encode("v2");
  journal.record(A, "main.tex", v1);
  journal.record(A, "refs.bib", enc.encode("@x{"));
  // The commit read v1; v2 was saved while it was out.
  const index = new Map([["main.tex", await blobId(v1)], ["other.tex", "abc"]]);
  journal.record(A, "main.tex", v2);
  await journal.settle(A, index);
  const left = await journal.entries(A);
  eq("the edit saved while the commit was out stays", left.map((e) => [e.path, dec.decode(e.bytes)]),
     [["main.tex", "v2"], ["refs.bib", "@x{"]]);
  await journal.settle(A, new Map([["main.tex", await blobId(v2)], ["refs.bib", await blobId(enc.encode("@x{"))]]));
  eq("and the next commit settles it", store.map.size, 0);
}

console.log("\na deleted file is not brought back");
{
  const journal = new EditJournal(memoryJournalStore());
  journal.record(A, "old.tex", enc.encode("x"));
  journal.drop(A, "old.tex");
  eq("its entry is gone", (await journal.recover(A, new Map())).length, 0);
}

console.log("\none branch's edits are not another's");
{
  const store = memoryJournalStore();
  const journal = new EditJournal(store);
  journal.record(A, "main.tex", enc.encode("on 18"));
  journal.record(B, "main.tex", enc.encode("on 19"));
  const offered = await journal.recover(B, new Map([["main.tex", enc.encode("disk")]]));
  eq("branch 19's boot sees its own entry", offered.map((e) => dec.decode(e.bytes)), ["on 19"]);
  await journal.settle(B, new Map([["main.tex", await blobId(enc.encode("on 19"))]]));
  eq("settling 19 leaves 18's", [...store.map.values()].map((e) => e.scope), [A]);
}

console.log("\nentries a month old are dropped");
{
  let clock = 1000;
  const store = memoryJournalStore();
  const journal = new EditJournal(store, { now: () => clock });
  journal.record(A, "stale.tex", enc.encode("x"));
  clock += JOURNAL_MAX_AGE_MS + 1;
  journal.record(A, "fresh.tex", enc.encode("y"));
  eq("only the recent one is left", (await journal.entries(A)).map((e) => e.path), ["fresh.tex"]);
  eq("and the old one left the store", store.map.size, 1);
}

console.log("\na failing store does not wedge the queue");
{
  const store = memoryJournalStore();
  let fail = true;
  const put = store.put.bind(store);
  store.put = async (entry) => { if (fail) { fail = false; throw new Error("quota"); } return put(entry); };
  const journal = new EditJournal(store);
  let rejected = false;
  await journal.record(A, "a.tex", enc.encode("1")).catch(() => { rejected = true; });
  check("the failed record rejects", rejected);
  await journal.record(A, "a.tex", enc.encode("2"));
  eq("and the next one lands", (await journal.entries(A)).map((e) => dec.decode(e.bytes)), ["2"]);
}

console.log("\nthe recorded bytes are a copy");
{
  const journal = new EditJournal(memoryJournalStore());
  const bytes = enc.encode("abc");
  const recorded = journal.record(A, "m.tex", bytes);
  bytes[0] = 0x78;
  await recorded;
  eq("a buffer reused after the save does not change the entry",
     dec.decode((await journal.entries(A))[0].bytes), "abc");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log("failures: " + failures.join("; ")); process.exit(1); }
