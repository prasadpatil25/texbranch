// Tests for "Suggest fix" (src/tex/fixer.js).
//
// The feature sends a user's document text to a model the user chose, with
// the user's key, from the page. What must hold is what is sent (the lines
// around the error and the preamble, nothing else; the key in a header, never
// a URL), how each kind of provider is called (OpenAI-compatible, Anthropic
// with its browser header, Chrome's built-in model), what a failure says, and
// that a proposed edit is applied only to a line that was sent and still
// reads as the model says. No network: fetch, storage and Chrome's
// LanguageModel are stood in for.
//
// Run with: node src/test-tex-fixer.mjs

import {
  PROVIDERS, providerById, buildPrompt, askModel, parseFix, planEdits, FixError,
  readFixSettings, writeFixSettings, forgetFixKey, consented, consent, AROUND, FILE_NAMES
} from "./tex/fixer.js";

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
async function rejects(name, fn, test) {
  try { await fn(); check(name, false, "did not throw"); }
  catch (err) { check(name, test(err), `${err && err.kind}: ${err && err.message}`); }
}

const doc = [
  "\\documentclass{article}",
  "\\usepackage{graphicx}",
  "\\begin{document}",
  ...Array.from({ length: 80 }, (_, i) => `Line ${i + 4} of the body.`),
  "\\toprule",
  ...Array.from({ length: 40 }, (_, i) => `More ${i + 85}.`),
  "\\end{document}"
];
const error = { message: "Undefined control sequence.", line: 84, file: "main.tex",
                excerpt: "./main.tex:84: Undefined control sequence.\nl.84 \\toprule",
                hint: "\\toprule comes from the booktabs package, which is not loaded." };

console.log("what is sent");
{
  const p = buildPrompt({ error, file: "main.tex", lines: doc, compiler: "xelatex" });
  eq("the lines around the error, AROUND either side", p.window, { from: 84 - AROUND, to: 84 + AROUND });
  eq("and the file's preamble, the lines before \\begin{document}, which the window does not hold", p.preamble, { from: 1, to: 2 });
  check("numbered as in the file", p.user.includes("  84| \\toprule") && p.user.includes("   2| \\usepackage{graphicx}"));
  check("with the error, TeX's lines and the hint already known",
        p.user.includes("Error at line 84: Undefined control sequence.") && p.user.includes("l.84 \\toprule") && p.user.includes("booktabs package"));
  check("the compiler and the release", p.user.startsWith("Compiler: XeLaTeX (TeX Live 2026)"));
  check("and no line outside the window or the preamble", !p.user.includes("Line 50 of") && !p.user.includes("More 110.") && !p.user.includes("\\end{document}"));
  check("the instructions ask for JSON with exact old text", /"old": "<the exact current text/.test(p.system));
  const chapter = buildPrompt({ error: { ...error, line: 3 }, file: "ch1.tex", lines: ["\\section{A}", "x", "\\toprule"] });
  eq("a chapter with no preamble sends its window alone", [chapter.preamble, chapter.window], [null, { from: 1, to: 3 }]);
  const top = buildPrompt({ error: { ...error, line: 2 }, file: "main.tex", lines: doc });
  eq("a window that holds the preamble does not send it twice", top.preamble, null);

  // The project's file names, as Overleaf's Error Assist sends them: a path
  // in the document can be matched to one the project has.
  const named = buildPrompt({ error, file: "main.tex", lines: doc, files: ["main.tex", "figures/Plot.png", "refs.bib", "main.tex"] });
  check("the project's file names, sorted, once each",
        named.user.includes("The project's files:\nfigures/Plot.png\nmain.tex\nrefs.bib") && named.files === 3, named.user.slice(-80));
  check("and the instructions say why", /names of the project's files/.test(named.system));
  const many = buildPrompt({ error, file: "main.tex", lines: doc, files: Array.from({ length: 250 }, (_, i) => `f${String(i).padStart(3, "0")}.tex`) });
  check("at most FILE_NAMES of them, saying how many there are",
        many.files === FILE_NAMES && many.user.includes(`(the first ${FILE_NAMES} of 250)`) && !many.user.includes("f249.tex"));
  eq("none, and nothing is said about files", [p.files, p.user.includes("The project's files")], [0, false]);

  // A different fix: what was already suggested, and a request for another.
  const again = buildPrompt({ error, file: "main.tex", lines: doc, previous: [
    { explanation: "Load booktabs.", edits: [{ line: 2, old: "\\usepackage{graphicx}", new: "\\usepackage{graphicx}\n\\usepackage{booktabs}" }] },
    { explanation: "Use \\hline.", edits: [] }
  ] });
  check("the suggestions already shown are sent, each edit as it was proposed",
        again.user.includes("Already suggested, and the user asks for a different fix:") &&
        again.user.includes("Suggestion 1: Load booktabs.") && again.user.includes('line 2: "\\\\usepackage{graphicx}" -> ') &&
        again.user.includes("Suggestion 2: Use \\hline.\n  (no edit)"), again.user.slice(again.user.indexOf("Already")));
  check("and another is asked for", /Propose another fix, not one of these/.test(again.user));
  check("a first ask says nothing of earlier ones", !p.user.includes("Already suggested"));
}

console.log("how each provider is called");
{
  const prompt = { system: "S", user: "U" };
  const fake = (answer, status = 200) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return { ok: status >= 200 && status < 300, status, text: async () => typeof answer === "string" ? answer : JSON.stringify(answer) };
    };
    return { calls, fetchImpl };
  };
  const openai = fake({ choices: [{ message: { content: "{\"explanation\":\"x\",\"edits\":[]}" } }] });
  const text = await askModel({ provider: "openrouter", model: "some/model:free", key: "sk-test" }, prompt, { fetchImpl: openai.fetchImpl });
  eq("an OpenAI-compatible host: its chat/completions, the model's text back",
     [openai.calls[0].url, text], ["https://openrouter.ai/api/v1/chat/completions", "{\"explanation\":\"x\",\"edits\":[]}"]);
  eq("the key as a bearer header, never in the address",
     [openai.calls[0].init.headers.authorization, openai.calls[0].url.includes("sk-test")], ["Bearer sk-test", false]);
  eq("the system and user messages, the model named", [openai.calls[0].body.model, openai.calls[0].body.messages.map((m) => m.role)],
     ["some/model:free", ["system", "user"]]);
  const gemini = fake({ choices: [{ message: { content: "ok" } }] });
  await askModel({ provider: "gemini", model: "gemini-x", key: "g" }, prompt, { fetchImpl: gemini.fetchImpl });
  eq("Gemini through its OpenAI-compatible endpoint", gemini.calls[0].url, "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions");

  const anthropic = fake({ content: [{ type: "text", text: "A" }, { type: "text", text: "B" }] });
  const atext = await askModel({ provider: "anthropic", model: "claude-x", key: "ak" }, prompt, { fetchImpl: anthropic.fetchImpl });
  const h = anthropic.calls[0].init.headers;
  eq("Anthropic: its messages endpoint, its key header, its version, and its header for a call from a page",
     [anthropic.calls[0].url, h["x-api-key"], h["anthropic-version"], h["anthropic-dangerous-direct-browser-access"], h.authorization],
     ["https://api.anthropic.com/v1/messages", "ak", "2023-06-01", "true", undefined]);
  eq("the system apart, the text blocks joined", [anthropic.calls[0].body.system, atext], ["S", "AB"]);

  const local = fake({ choices: [{ message: { content: "L" } }] });
  await askModel({ provider: "custom", model: "llama3", baseUrl: "http://localhost:11434/v1/" }, prompt, { fetchImpl: local.fetchImpl });
  eq("a local endpoint: the user's address, no key, no authorization header",
     [local.calls[0].url, "authorization" in local.calls[0].init.headers], ["http://localhost:11434/v1/chat/completions", false]);

  const chromeCalls = [];
  const chrome = {
    async availability() { return "downloadable"; },
    async create(options) {
      chromeCalls.push(["create", options.initialPrompts]);
      options.monitor?.({ addEventListener: (type, fn) => fn({ loaded: 0.5 }) });
      return { async prompt(user, o) { chromeCalls.push(["prompt", user, !!o?.responseConstraint]); return "C"; }, destroy() { chromeCalls.push(["destroy"]); } };
    }
  };
  const progress = [];
  const ctext = await askModel({ provider: "chrome" }, prompt, { chrome, onProgress: (e) => progress.push(e.loaded) });
  eq("Chrome's built-in model: the system as its first prompt, a schema for the answer, the session closed",
     [ctext, chromeCalls], ["C", [["create", [{ role: "system", content: "S" }]], ["prompt", "U", true], ["destroy"]]]);
  eq("and the model's download reported", progress, [0.5]);
  const older = { async availability() { return "available"; },
    async create() { let n = 0; return { async prompt(u, o) { if (o?.responseConstraint && n++ === 0) throw new Error("responseConstraint is not supported"); return "plain"; } }; } };
  eq("a Prompt API without structured output is asked plainly", await askModel({ provider: "chrome" }, prompt, { chrome: older }), "plain");
}

console.log("what a failure says");
{
  const prompt = { system: "S", user: "U" };
  const status = (code, body = "{\"error\":{\"message\":\"nope\"}}") => async () => ({ ok: false, status: code, text: async () => body });
  await rejects("a refused key says so", () => askModel({ provider: "openai", model: "m", key: "bad" }, prompt, { fetchImpl: status(401) }),
    (e) => e instanceof FixError && e.kind === "key" && /OpenAI refused the key \(401\): nope/.test(e.message));
  await rejects("a rate limit says so", () => askModel({ provider: "openrouter", model: "m", key: "k" }, prompt, { fetchImpl: status(429) }),
    (e) => e.kind === "rate" && /too many requests/.test(e.message));
  await rejects("an unknown model says so", () => askModel({ provider: "groq", model: "nosuch", key: "k" }, prompt, { fetchImpl: status(404) }),
    (e) => e.kind === "model");
  await rejects("an unreachable host names the address", () => askModel({ provider: "custom", model: "m", baseUrl: "http://localhost:1234/v1" }, prompt,
    { fetchImpl: async () => { throw new TypeError("Failed to fetch"); } }), (e) => e.kind === "network" && /localhost:1234/.test(e.message));
  await rejects("no model named", () => askModel({ provider: "openai", key: "k" }, prompt, { fetchImpl: async () => ({}) }),
    (e) => e.kind === "setup" && /name a model/.test(e.message));
  await rejects("no key where one is needed", () => askModel({ provider: "anthropic", model: "m" }, prompt, { fetchImpl: async () => ({}) }),
    (e) => e.kind === "setup" && /needs a key/.test(e.message));
  await rejects("an address that is not http(s)", () => askModel({ provider: "custom", model: "m", baseUrl: "ftp://x" }, prompt, { fetchImpl: async () => ({}) }),
    (e) => e.kind === "setup");
  await rejects("a browser without a built-in model", () => askModel({ provider: "chrome" }, prompt, { chrome: undefined }),
    (e) => e.kind === "setup" && /no built-in model/.test(e.message));
  await rejects("nothing chosen", () => askModel({ provider: "off" }, prompt, {}), (e) => e.kind === "setup");
}

console.log("reading the answer");
{
  const edit = { line: 3, old: "\\begin{document}", new: "\\usepackage{booktabs}\n\\begin{document}" };
  eq("a JSON object", parseFix(JSON.stringify({ explanation: "Load booktabs.", edits: [edit] })), { explanation: "Load booktabs.", edits: [edit] });
  eq("in a fenced block, with words around it", parseFix("Here:\n```json\n" + JSON.stringify({ explanation: "E", edits: [edit] }) + "\n```\nDone.").edits, [edit]);
  eq("plain words and no JSON: an explanation and no edit", parseFix("Install the package."), { explanation: "Install the package.", edits: [] });
  eq("edits that are not edits are dropped", parseFix(JSON.stringify({ explanation: "x", edits: [
    { line: "two", old: "a", new: "b" }, { line: 4, old: "same", new: "same" }, { line: 5, old: 1, new: "b" }, edit] })).edits, [edit]);
  eq("at most ten", parseFix(JSON.stringify({ explanation: "x", edits: Array.from({ length: 14 }, (_, i) => ({ line: i + 1, old: "a", new: "b" })) })).edits.length, 10);
}

console.log("which edits may be applied");
{
  const lines = ["\\documentclass{article}", "\\usepackage{graphicx}   ", "\\begin{document}", "\\toprule", "x"];
  const shown = [{ from: 2, to: 5 }];
  const { ok, refused } = planEdits(lines, [
    { line: 2, old: "\\usepackage{graphicx}", new: "\\usepackage{graphicx}\n\\usepackage{booktabs}" },
    { line: 4, old: "\\midrule", new: "\\hline" },
    { line: 1, old: "\\documentclass{article}", new: "\\documentclass{report}" },
    { line: 2, old: "\\usepackage{graphicx}", new: "again" },
    { line: 9, old: "x", new: "y" }
  ], shown);
  eq("a line that reads as the model says, trailing spaces aside, may be", ok.map((e) => e.line), [2]);
  eq("a line that reads otherwise, one not sent, one already edited, one that is not there, may not",
     refused.map((r) => [r.line, r.reason.split(" ").slice(0, 3).join(" ")]),
     [[4, "the line does"], [1, "the line was"], [2, "another edit changes"], [9, "there is no"]]);
}

console.log("where the choice and the key are kept");
{
  const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
  const local = store(), session = store();
  eq("nothing chosen at first", readFixSettings({ local, session }), { provider: "off", model: "", baseUrl: "", remember: false, key: "" });
  writeFixSettings({ provider: "openrouter", model: "m:free", key: "sk-1" }, { local, session });
  eq("the key in this tab's storage unless asked to remember it", [session.m.get("rrd.fix.key"), local.m.has("rrd.fix.key")], ["sk-1", false]);
  check("and never among the settings", !local.m.get("rrd.fix").includes("sk-1"));
  writeFixSettings({ provider: "openrouter", model: "m:free", key: "sk-2", remember: true }, { local, session });
  eq("remembered, in this browser's, the tab's copy gone", [local.m.get("rrd.fix.key"), session.m.has("rrd.fix.key")], ["sk-2", false]);
  eq("read back", readFixSettings({ local, session }), { provider: "openrouter", model: "m:free", baseUrl: "", remember: true, key: "sk-2" });
  forgetFixKey({ local, session });
  eq("forgotten", readFixSettings({ local, session }).key, "");
  check("a provider is asked about once", !consented("openrouter", { local }) && (consent("openrouter", { local }), consented("openrouter", { local })) && !consented("openai", { local }));
}

console.log("the providers");
{
  check("every provider but Chrome's has an https endpoint or is the user's own",
        PROVIDERS.every((p) => p.kind === "chrome" || p.id === "custom" || /^https:\/\//.test(p.baseUrl)));
  check("OpenCode Zen is not offered: it answers no browser's preflight", !providerById("opencode"));
  check("nor GitHub Models: retired 2026-07-30", !PROVIDERS.some((p) => /github/i.test(p.id + p.name)));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
