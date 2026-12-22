// Find and replace across a project, and a citation from its DOI.
//
// A replacement writes every file it matched, so what counts as a match and
// what is put in its place is checked here, not discovered in a thesis. The
// DOI half checks the entries the registries really send (Crossref's and
// DataCite's, captured 2026-12-22) against the entry a person would write.
//
//   node src/test-tex-search.mjs

import { searchFiles, replaceMatches, queryPattern, isSearchable, MATCH_LIMIT } from "./tex/search.js";
import { doiIn, fetchEntry, parseEntry, entryKey, tidyEntry, keyOfDoi, appendEntry, bibFilesIn } from "./tex/doi.js";
import { bibEntries } from "./tex/assist.js";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`  PASS  ${name}`); } else { failed++; console.log(`  FAIL  ${name}${detail ? `   [${detail}]` : ""}`); }
}
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
const T = String.raw;

console.log("matches in every file, by line");
{
  const files = new Map([
    ["b.tex", "one\r\n  two Alpha here\r\nalpha alphabet\n"],
    ["a.tex", T`\alpha and $\alpha_1$`],
    ["c.bib", "nothing"]
  ]);
  const all = searchFiles(files, "alpha");
  eq("in path order, with their lines", all.matches.map((m) => `${m.path}:${m.line}`), ["a.tex:1", "a.tex:1", "b.tex:2", "b.tex:3", "b.tex:3"]);
  eq("and how many files", [all.files, all.more], [2, false]);
  eq("each with the text around it, its line's own", [all.matches[2].before, all.matches[2].text, all.matches[2].after], ["two ", "Alpha", " here"]);
  eq("the offsets are the match's", files.get("b.tex").slice(all.matches[2].from, all.matches[2].to), "Alpha");
  eq("match case", searchFiles(files, "Alpha", { matchCase: true }).matches.length, 1);
  eq("whole word: not alphabet, and \\alpha_1's underscore is TeX's, so still a word", searchFiles(files, "alpha", { wholeWord: true }).matches.map((m) => `${m.path}:${m.line}`), ["a.tex:1", "b.tex:2", "b.tex:3"]);
  eq("an accented neighbour is a letter", searchFiles(new Map([["x", "café caf"]]), "caf", { wholeWord: true }).matches.map((m) => m.from), [5]);
  eq("a query is not an expression unless asked", searchFiles(new Map([["x", "a.c abc \\frac{1}{2}"]]), "a.c").matches.length, 1);
  eq("nor are braces and backslashes", searchFiles(new Map([["x", "a.c abc \\frac{1}{2}"]]), "\\frac{1}").matches.length, 1);
  eq("an expression is, line by line", searchFiles(new Map([["x", "ab\nab c"]]), "^ab$", { regex: true }).matches.map((m) => m.line), [1]);
  eq("one that can match nothing ends", searchFiles(new Map([["x", "aab"]]), "a*", { regex: true }).matches.length, 1);
  let threw = "";
  try { queryPattern("(", { regex: true }); } catch (err) { threw = err.name; }
  eq("one that is not an expression says so", threw, "SyntaxError");
  eq("no query, no matches", searchFiles(files, "").matches.length, 0);
  const many = searchFiles(new Map([["x", "a".repeat(MATCH_LIMIT + 5)]]), "a");
  eq("past the limit it stops, and says there are more", [many.matches.length, many.more], [MATCH_LIMIT, true]);
  eq("sources are searched, build outputs, images and PDFs are not",
    ["main.tex", "refs.bib", "my.sty", "data/x.csv", "main.aux", "main.log", "fig.png", "main.pdf", "main.bbl"].map(isSearchable), [true, true, true, true, false, false, false, false, false]);
}

console.log("replacing");
{
  eq("a plain replacement is taken as written, dollars and backslashes too", replaceMatches(T`\foo \foo`, T`\foo`, T`$1\bar$&`), { text: T`$1\bar$& $1\bar$&`, count: 2 });
  eq("an expression's may name its groups", replaceMatches("a-b c-d", "(\\w)-(\\w)", "$2$1$$$&$3", { regex: true }), { text: "ba$a-b$3 dc$c-d$3", count: 2 });
  eq("and named ones", replaceMatches("x=1", "(?<k>\\w)=(?<v>\\d)", "$<v>:$<k>", { regex: true }), { text: "1:x", count: 1 });
  eq("line endings are left as they are", replaceMatches("a\r\na\r\n", "a", "b"), { text: "b\r\nb\r\n", count: 2 });
  eq("what is not matched is not counted", replaceMatches("abc", "x", "y"), { text: "abc", count: 0 });
}

const CROSSREF = " @article{Paskin_1999, title={Toward unique identifiers}, volume={87}, ISSN={0018-9219}, url={http://dx.doi.org/10.1109/5.771073}, DOI={10.1109/5.771073}, number={7}, journal={Proceedings of the IEEE}, publisher={Institute of Electrical and Electronics Engineers (IEEE)}, author={Paskin, N.}, year={1999}, month=July, pages={1208–1227} }";
const DATACITE = "@misc{https://doi.org/10.48550/arxiv.1706.03762,\n  doi = {10.48550/ARXIV.1706.03762},\n  url = {https://arxiv.org/abs/1706.03762},\n  author = {Vaswani, Ashish and Shazeer, Noam},\n  keywords = {Machine Learning (cs.LG)},\n  title = {Attention Is All You Need},\n  publisher = {arXiv},\n  year = {2017},\n  copyright = {perpetual}\n}\n";

console.log("a DOI in what is pasted");
eq("bare, a link, in a sentence, an arXiv number or link", [
  "10.1109/5.771073", " https://doi.org/10.1109/5.771073 ", "http://dx.doi.org/10.1002%2Fanie.201", "see doi:10.1016/S0140-6736(05)67889-0).",
  "arXiv:1706.03762v5", "https://arxiv.org/pdf/1706.03762.pdf", "hep-th/9901001"].map(doiIn),
["10.1109/5.771073", "10.1109/5.771073", "10.1002/anie.201", "10.1016/S0140-6736(05)67889-0", "10.48550/arXiv.1706.03762", "10.48550/arXiv.1706.03762", "10.48550/arXiv.hep-th/9901001"]);
eq("and nothing in what has none", ["", "hello", "https://example.org/10"].map(doiIn), [null, null, null]);

console.log("the entry a person would write");
{
  const crossref = parseEntry(CROSSREF);
  eq("Crossref's one line is read", [crossref.type, crossref.key, crossref.fields.length], ["article", "Paskin_1999", 12]);
  const tidy = tidyEntry(crossref, entryKey(crossref));
  check("keyed by author, year and first word", tidy.startsWith("@article{paskin1999unique,\n"), tidy);
  check("its month one BibTeX defines, its pages a TeX range, its number kept", / month {5}= jul,/.test(tidy) && tidy.includes("{1208--1227}") && tidy.includes("= {87}"), tidy);
  check("without the link that only repeats the DOI", !/\burl\b/.test(tidy) && tidy.includes("{10.1109/5.771073}"), tidy);
  const datacite = parseEntry(DATACITE);
  const second = tidyEntry(datacite, entryKey(datacite));
  check("DataCite's, keyed by a link, gets a key and keeps arXiv's own link", second.startsWith("@misc{vaswani2017attention,") && second.includes("arxiv.org/abs") && !/keywords|copyright/.test(second), second);
  eq("what is written is read back by the editor's own reader", bibEntries(tidy + "\n" + second).map((e) => e.key), ["paskin1999unique", "vaswani2017attention"]);
  eq("a taken key gets a letter", [entryKey(crossref, new Set(["paskin1999unique"])), entryKey(crossref, new Set(["paskin1999unique", "paskin1999uniqueb"]))], ["paskin1999uniqueb", "paskin1999uniquec"]);
  const accents = parseEntry("@article{x, author={Müller-Łuk{\\'a}cs, É. and Other, A.}, title={{The} α of Łódź & 50% of A_1 in $x_1$}, year=2020}");
  eq("a name in another spelling makes a plain key", entryKey(accents), "mullerlukacs2020lodz");
  check("characters TeX would not take are escaped, math left", tidyEntry(accents, "k").includes("Łódź \\& 50\\% of A\\_1 in $x_1$"), tidyEntry(accents, "k"));
  eq("no author, no year, no title still has a key", entryKey(parseEntry("@misc{a, publisher={Z}}")), "reference");
  eq("text that is no entry", [parseEntry("<html>"), parseEntry("@article{a, title={open"), parseEntry("")], [null, null, null]);
}

console.log("into the bibliography");
{
  const entry = "@misc{k,\n  year = {2020}\n}\n";
  eq("after what is there, a line between", appendEntry("@book{a,\n}\n\n\n", entry), `@book{a,\n}\n\n${entry}`);
  eq("in the file's own line endings", appendEntry("@book{a,\r\n}\r\n", entry), "@book{a,\r\n}\r\n\r\n@misc{k,\r\n  year = {2020}\r\n}\r\n");
  eq("a new file is the entry", appendEntry(null, entry), entry);
  eq("an entry with the DOI already is found, in any case and as a link", [
    keyOfDoi(`@article{mine, doi = {10.1109/5.771073}}\n${DATACITE}`, "10.48550/arxiv.1706.03762"),
    keyOfDoi("@article{mine, url = {https://doi.org/10.1109/5.771073}}", "10.1109/5.771073"), keyOfDoi("@article{mine, doi={10.1/x}}", "10.1109/5.771073")],
  ["https://doi.org/10.48550/arxiv.1706.03762", "mine", null]);
  eq("the .bib files a document reads", bibFilesIn("\\bibliography{refs, ./more.bib}\n%\\bibliography{old}\n\\addbibresource[location=local]{lit/a.bib}\n\\addbibresource{https://x.org/y.bib}"), ["refs.bib", "more.bib", "lit/a.bib"]);
}

console.log("asking doi.org");
{
  const asked = [];
  const answer = (status, text) => async (url, init) => { asked.push([url, init.headers.accept, init.credentials]); return { status, ok: status === 200, text: async () => text }; };
  eq("by the DOI, for BibTeX, with nothing of the page's", [await fetchEntry("10.1016/S0140-6736(05)1<2", { fetchImpl: answer(200, CROSSREF) }) === CROSSREF.trim(), asked[0]],
    [true, ["https://doi.org/10.1016/S0140-6736(05)1%3C2", "application/x-bibtex", "omit"]]);
  const words = async (fetchImpl) => fetchEntry("10.1/x", { fetchImpl }).then(() => "none", (err) => err.message);
  check("each failure in words", (await words(answer(404, ""))).includes("No publication is registered as 10.1/x") &&
    (await words(answer(503, ""))).includes("503") && (await words(answer(200, "<html>"))).includes("no BibTeX entry") &&
    (await words(async () => { throw new TypeError("Failed to fetch"); })).includes("could not be reached"));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
