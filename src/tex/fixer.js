// "Suggest fix": an error from the log view, sent to a language model the
// user chose, and its proposed edit shown as a diff to apply or not.
//
// Overleaf has this as part of its paid AI Assist (run by Writefull on its
// servers; the open-source code holds only the paywall notice). This app
// runs no model and no server for one: the page calls the model the user
// picks, with the user's own key, and nothing passes through us. Measured
// 2026-12-01, with CORS preflights from a neutral origin: OpenAI, Anthropic
// (with its anthropic-dangerous-direct-browser-access header), Gemini (its
// native and its OpenAI-compatible endpoints), OpenRouter, Groq, Mistral,
// DeepSeek and Together all answer a browser's call; OpenCode Zen answers no
// preflight, so a page cannot send it a key. Every one of them but Anthropic
// takes OpenAI's chat format, Gemini included, so there are three ways to
// call a model here: Chrome's built-in one (the Prompt API, Gemini Nano: no
// key, nothing leaves the computer; "downloadable" in a Chrome 158 on the
// development machine), Anthropic's, and an OpenAI-compatible endpoint (a
// preset base URL, or one of the user's own: a local Ollama or LM Studio).
// GitHub Models, which our GitHub sign-in would have reached for free, was
// retired on 2026-07-30.
//
// What is sent is kept small and shown first: the error, the lines TeX
// wrote for it, the hint the page already has, the lines of the file around
// it (numbered), the file's preamble when it has one, and the project's file
// names (as Overleaf's Error Assist sends them; no contents). "Suggest a
// different fix" asks again with the fixes already proposed. The answer is a
// proposed edit of lines that were sent, each naming the line's current
// text; one whose line no longer reads that way is not applied
// (planEdits()). Nothing is applied or compiled without a click.

/** The model providers, by the way they are called. */
export const PROVIDERS = [
  { id: "chrome", name: "Chrome's built-in model (on this computer, no key)", kind: "chrome" },
  { id: "openai", name: "OpenAI", kind: "openai", baseUrl: "https://api.openai.com/v1", key: true },
  { id: "anthropic", name: "Anthropic (Claude)", kind: "anthropic", baseUrl: "https://api.anthropic.com/v1", key: true },
  { id: "gemini", name: "Google Gemini", kind: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", key: true },
  { id: "openrouter", name: "OpenRouter", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", key: true },
  { id: "groq", name: "Groq", kind: "openai", baseUrl: "https://api.groq.com/openai/v1", key: true },
  { id: "mistral", name: "Mistral", kind: "openai", baseUrl: "https://api.mistral.ai/v1", key: true },
  { id: "deepseek", name: "DeepSeek", kind: "openai", baseUrl: "https://api.deepseek.com", key: true },
  { id: "together", name: "Together", kind: "openai", baseUrl: "https://api.together.xyz/v1", key: true },
  { id: "custom", name: "OpenAI-compatible, your own URL (Ollama, LM Studio, ...)", kind: "openai", baseUrl: "", key: "optional" }
];

export const providerById = (id) => PROVIDERS.find((p) => p.id === id) || null;

/** The most lines of the file around the error that are sent. */
export const AROUND = 20;
/** The most lines of a preamble that are sent. */
export const PREAMBLE_LINES = 80;
/**
 * The most file names sent. Overleaf's Error Assist sends the project's file
 * names with the error and the lines around it (its documentation says so;
 * its prompt is not public): a `File 'figs/plot.png' not found` is answered
 * by the name the project has, `figures/Plot.png`. Names only, no contents.
 */
export const FILE_NAMES = 200;

const SYSTEM = [
  "You fix LaTeX compile errors.",
  "You get one error from a compile log, the lines TeX wrote for it, what is already known about it,",
  "numbered lines of the file around the error, the file's preamble when it has one,",
  "and the names of the project's files (a path in the document may need to be one of them).",
  "Answer with one JSON object and nothing else:",
  '{"explanation": "one to three plain sentences: what is wrong and what the edit does",',
  ' "edits": [{"line": <number>, "old": "<the exact current text of that line>", "new": "<its replacement>"}]}',
  "Edit only lines you were shown, in the file named. Keep the edit as small as the fix allows.",
  'To add lines, keep the shown line in "new" and add them after it, separated by \\n.',
  'If the fix is not in the lines shown (a package to install, a font TeX Live lacks, a file to add),',
  'give "edits": [] and say what to do in the explanation.'
].join("\n");

/**
 * The prompt for one error.
 *
 * @param {Object} c
 * @param {{message: string, line: number|null, file: string|null, excerpt?: string, hint?: string}} c.error
 * @param {string} c.file the file the lines are from
 * @param {string[]} c.lines the file's whole text, as lines
 * @param {string} [c.compiler] pdflatex, xelatex, lualatex, latex
 * @param {string[]} [c.files] the project's file names (no contents), at most FILE_NAMES of them sent
 * @param {Array<{explanation: string, edits: Array<{line: number, old: string, new: string}>}>} [c.previous]
 *   fixes already proposed for this error, for "Suggest a different fix": the model is told what it said and asked for another
 * @returns {{system: string, user: string, window: {from: number, to: number}, preamble: {from: number, to: number}|null, files: number}}
 */
export function buildPrompt({ error, file, lines, compiler = "pdflatex", files = [], previous = [] }) {
  const at = Math.min(Math.max(error.line || 1, 1), Math.max(lines.length, 1));
  const from = Math.max(1, at - AROUND);
  const to = Math.min(lines.length, at + AROUND);
  const numbered = (a, b) => lines.slice(a - 1, b).map((text, i) => `${String(a + i).padStart(4)}| ${text}`).join("\n");
  // The preamble, when the file has one and the window does not already
  // hold it: the packages loaded say what a command or an environment has.
  let preamble = null;
  const begin = lines.findIndex((l) => /\\begin\{document\}/.test(l));
  if (lines.some((l) => /^\s*\\documentclass/.test(l)) && begin > 0) {
    const end = Math.min(begin, PREAMBLE_LINES);
    if (end >= 1 && !(from <= 1 && to >= end)) preamble = { from: 1, to: end };
  }
  const names = { pdflatex: "pdfLaTeX", xelatex: "XeLaTeX", lualatex: "LuaLaTeX", latex: "LaTeX (DVI)" };
  const parts = [
    `Compiler: ${names[compiler] || compiler} (TeX Live 2026)`,
    `File: ${file}`,
    `Error${error.line ? ` at line ${error.line}` : ""}: ${error.message}`
  ];
  if (error.excerpt) parts.push(`What TeX wrote:\n${error.excerpt}`);
  if (error.hint) parts.push(`Already known: ${error.hint}`);
  if (preamble) parts.push(`Preamble of ${file} (lines ${preamble.from}-${preamble.to}):\n${numbered(preamble.from, preamble.to)}`);
  parts.push(`Lines ${from}-${to} of ${file}:\n${numbered(from, to)}`);
  const fileNames = [...new Set(files.map(String))].sort();
  const sent = fileNames.slice(0, FILE_NAMES);
  if (sent.length) {
    parts.push(`The project's files${fileNames.length > sent.length ? ` (the first ${sent.length} of ${fileNames.length})` : ""}:\n${sent.join("\n")}`);
  }
  // A different fix: the ones already proposed, which the user did not take.
  if (previous.length) {
    const said = previous.map((p, i) => `Suggestion ${i + 1}: ${p.explanation || "(no explanation)"}` +
      (p.edits.length ? `\n${p.edits.map((e) => `  line ${e.line}: ${JSON.stringify(e.old)} -> ${JSON.stringify(e.new)}`).join("\n")}` : "\n  (no edit)"));
    parts.push(`Already suggested, and the user asks for a different fix:\n${said.join("\n")}\n` +
      "Propose another fix, not one of these. If none of them was wrong, say why in the explanation and propose the next most likely fix.");
  }
  return { system: SYSTEM, user: parts.join("\n\n"), window: { from, to }, preamble, files: sent.length };
}

/** A failure the page can say in a sentence. */
export class FixError extends Error {
  constructor(message, { kind = "failed", status = null } = {}) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

function httpFailure(provider, status, body) {
  const said = (() => { try { const j = JSON.parse(body); return j.error?.message || j.message || ""; } catch { return ""; } })();
  if (status === 401 || status === 403) return new FixError(`${provider.name} refused the key (${status})${said ? `: ${said}` : ""}`, { kind: "key", status });
  if (status === 429) return new FixError(`${provider.name} says too many requests for now (429)${said ? `: ${said}` : ""}`, { kind: "rate", status });
  if (status === 404) return new FixError(`${provider.name} does not know that model or address (404)${said ? `: ${said}` : ""}`, { kind: "model", status });
  return new FixError(`${provider.name} answered ${status}${said ? `: ${said}` : ""}`, { status });
}

/**
 * Ask the chosen model. `fetchImpl` and `chrome` (the LanguageModel global)
 * are passed in so the suites can stand in for them.
 *
 * @param {{provider: string, model?: string, baseUrl?: string, key?: string}} settings
 * @param {{system: string, user: string}} prompt
 * @returns {Promise<string>} the model's text
 */
export async function askModel(settings, prompt, { fetchImpl = globalThis.fetch?.bind(globalThis), chrome = globalThis.LanguageModel, onProgress = () => {}, signal } = {}) {
  const provider = providerById(settings.provider);
  if (!provider) throw new FixError("no model is chosen in the settings", { kind: "setup" });

  if (provider.kind === "chrome") {
    if (!chrome) throw new FixError("this browser has no built-in model (Chrome 148 or later on a desktop has one)", { kind: "setup" });
    const availability = await chrome.availability();
    if (availability === "unavailable") throw new FixError("Chrome's built-in model is not available on this computer", { kind: "setup" });
    const session = await chrome.create({
      initialPrompts: [{ role: "system", content: prompt.system }],
      monitor(m) { m.addEventListener("downloadprogress", (e) => onProgress({ type: "download", loaded: e.loaded })); },
      signal
    });
    try {
      return await session.prompt(prompt.user, { responseConstraint: FIX_SCHEMA, signal });
    } catch (err) {
      // An older Prompt API without structured output: ask plainly.
      if (/responseConstraint|not supported/i.test(String(err && err.message))) return await session.prompt(prompt.user, { signal });
      throw err;
    } finally {
      session.destroy?.();
    }
  }

  const model = String(settings.model || "").trim();
  if (!model) throw new FixError(`name a model for ${provider.name} in the settings`, { kind: "setup" });
  const base = String((provider.id === "custom" ? settings.baseUrl : provider.baseUrl) || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new FixError("the endpoint's address must start with https:// (or http:// for this computer)", { kind: "setup" });
  if (provider.key === true && !settings.key) throw new FixError(`${provider.name} needs a key: add yours in the settings`, { kind: "setup" });

  let response;
  try {
    if (provider.kind === "anthropic") {
      response = await fetchImpl(`${base}/messages`, {
        method: "POST", signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": settings.key,
          "anthropic-version": "2023-06-01",
          // Anthropic's own name for a call made from a page with the user's key.
          "anthropic-dangerous-direct-browser-access": "true"
        },
        body: JSON.stringify({ model, max_tokens: 1024, system: prompt.system, messages: [{ role: "user", content: prompt.user }] })
      });
    } else {
      response = await fetchImpl(`${base}/chat/completions`, {
        method: "POST", signal,
        headers: { "content-type": "application/json", ...(settings.key ? { authorization: `Bearer ${settings.key}` } : {}) },
        body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }] })
      });
    }
  } catch (err) {
    if (err && err.name === "AbortError") throw err;
    throw new FixError(`could not reach ${provider.name} at ${base} (${err && err.message ? err.message : err})`, { kind: "network" });
  }
  const body = await response.text();
  if (!response.ok) throw httpFailure(provider, response.status, body);
  let json;
  try { json = JSON.parse(body); } catch { throw new FixError(`${provider.name} answered something that is not JSON`); }
  const text = provider.kind === "anthropic"
    ? (json.content || []).filter((b) => b.type === "text").map((b) => b.text).join("")
    : json.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new FixError(`${provider.name} answered with no text`);
  return text;
}

/** The answer's shape, for a model that takes a JSON schema (Chrome's). */
export const FIX_SCHEMA = {
  type: "object",
  properties: {
    explanation: { type: "string" },
    edits: { type: "array", items: { type: "object", properties: {
      line: { type: "integer" }, old: { type: "string" }, new: { type: "string" }
    }, required: ["line", "old", "new"] } }
  },
  required: ["explanation", "edits"]
};

/**
 * The model's answer, read leniently: a fenced block, text around the
 * object, or a bare explanation with no JSON at all (no edits then).
 *
 * @returns {{explanation: string, edits: Array<{line: number, old: string, new: string}>}}
 */
export function parseFix(text) {
  const raw = String(text || "").trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  let json = null;
  if (start >= 0 && end > start) { try { json = JSON.parse(body.slice(start, end + 1)); } catch { json = null; } }
  if (!json || typeof json !== "object") return { explanation: raw.slice(0, 2000), edits: [] };
  const edits = (Array.isArray(json.edits) ? json.edits : []).slice(0, 10)
    .filter((e) => e && Number.isInteger(Number(e.line)) && typeof e.old === "string" && typeof e.new === "string")
    .map((e) => ({ line: Number(e.line), old: e.old, new: e.new }))
    .filter((e) => e.old !== e.new);
  return { explanation: String(json.explanation || "").slice(0, 2000), edits };
}

/**
 * Which edits may be applied to the file as it reads now: a line that was
 * sent, that still reads as the edit says, and that no other edit touches.
 * Compared without trailing spaces, which a model drops.
 *
 * @param {string[]} lines the file's text now
 * @param {Array<{line: number, old: string, new: string}>} edits
 * @param {{from: number, to: number}[]} shown the line ranges that were sent
 * @returns {{ok: Array<{line: number, old: string, new: string}>, refused: Array<{line: number, reason: string}>}}
 */
export function planEdits(lines, edits, shown) {
  const ok = [];
  const refused = [];
  const seen = new Set();
  const inShown = (n) => shown.some((r) => r && n >= r.from && n <= r.to);
  for (const edit of edits) {
    if (edit.line < 1 || edit.line > lines.length) { refused.push({ line: edit.line, reason: "there is no such line" }); continue; }
    if (!inShown(edit.line)) { refused.push({ line: edit.line, reason: "the line was not among those sent" }); continue; }
    if (seen.has(edit.line)) { refused.push({ line: edit.line, reason: "another edit changes the same line" }); continue; }
    if (lines[edit.line - 1].replace(/\s+$/, "") !== edit.old.replace(/\s+$/, "")) {
      refused.push({ line: edit.line, reason: "the line does not read as the model says (it may have changed since)" });
      continue;
    }
    seen.add(edit.line);
    ok.push(edit);
  }
  return { ok, refused };
}

/**
 * Where the choice is kept: the provider, the model and a custom address in
 * this browser's storage; the key in this tab's (sessionStorage) unless the
 * user asks this browser to remember it. Never in a URL, a branch or a
 * commit; sent only to the chosen provider.
 */
const SETTINGS_KEY = "rrd.fix";
const KEY_KEY = "rrd.fix.key";
const CONSENT_KEY = "rrd.fix.consent";

export function readFixSettings({ local = globalThis.localStorage, session = globalThis.sessionStorage } = {}) {
  let saved = {};
  try { saved = JSON.parse(local?.getItem(SETTINGS_KEY) || "{}") || {}; } catch { saved = {}; }
  let key = "";
  try { key = session?.getItem(KEY_KEY) || local?.getItem(KEY_KEY) || ""; } catch { key = ""; }
  return { provider: saved.provider || "off", model: saved.model || "", baseUrl: saved.baseUrl || "", remember: !!saved.remember, key };
}

export function writeFixSettings({ provider, model = "", baseUrl = "", key = "", remember = false },
                                 { local = globalThis.localStorage, session = globalThis.sessionStorage } = {}) {
  local.setItem(SETTINGS_KEY, JSON.stringify({ provider, model, baseUrl, remember: !!remember }));
  local.removeItem(KEY_KEY);
  session.removeItem(KEY_KEY);
  if (key) (remember ? local : session).setItem(KEY_KEY, key);
}

export function forgetFixKey({ local = globalThis.localStorage, session = globalThis.sessionStorage } = {}) {
  local?.removeItem(KEY_KEY);
  session?.removeItem(KEY_KEY);
}

/** Whether the user has said, once, that this provider may be sent errors without asking. */
export function consented(provider, { local = globalThis.localStorage } = {}) {
  try { return (JSON.parse(local?.getItem(CONSENT_KEY) || "[]") || []).includes(provider); } catch { return false; }
}

export function consent(provider, { local = globalThis.localStorage } = {}) {
  let list = [];
  try { list = JSON.parse(local.getItem(CONSENT_KEY) || "[]") || []; } catch { list = []; }
  if (!list.includes(provider)) list.push(provider);
  local.setItem(CONSENT_KEY, JSON.stringify(list));
}
