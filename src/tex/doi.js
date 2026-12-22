// A citation from its DOI: the BibTeX entry the DOI's own registry gives.
//
// doi.org answers a request that asks for application/x-bibtex by sending it
// to the registry that holds the record (Crossref for most journals and
// proceedings, DataCite for arXiv, Zenodo and datasets), and both answer a
// web page (checked 2026-12-22: CORS on the redirect and on the answer, and
// Accept needs no preflight). So the browser asks directly: no service of
// ours, no key, and nothing sent but the DOI.
//
// The entries come as the registries write them: Crossref's on one line with
// a key such as Paskin_1999 and months BibTeX does not define, DataCite's
// keyed by a URL. tidyEntry() writes the entry a person would: a field a
// line, a key made of author, year and first word, no field that only
// repeats another.

const REGISTRY = "https://doi.org/";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The DOI in what someone pastes: a DOI, its link, or an arXiv number or link; null when there is none. */
export function doiIn(text) {
  const given = String(text || "").trim();
  const arxiv = /^(?:arxiv:\s*|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/)?(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?$/i.exec(given);
  if (arxiv) return `10.48550/arXiv.${arxiv[1]}`;
  let from = given;
  try { from = decodeURIComponent(given); } catch { /* a stray percent: as it is */ }
  const doi = /\b(10\.\d{4,9}\/[^\s"<>{}]+)/.exec(from);
  if (!doi) return null;
  // A link's query, and the punctuation a sentence puts after a DOI.
  let found = doi[1].replace(/[?#].*$/, "").replace(/[.,;:'\]]+$/, "");
  while (found.endsWith(")") && (found.match(/\(/g) || []).length < (found.match(/\)/g) || []).length) found = found.slice(0, -1);
  return found;
}

/**
 * The entry for a DOI, as the registry writes it.
 * @throws {Error} in words for the dialog
 */
export async function fetchEntry(doi, { fetchImpl = fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(REGISTRY + doi.split("/").map(encodeURIComponent).join("/"), {
      headers: { accept: "application/x-bibtex" }, referrerPolicy: "no-referrer", credentials: "omit"
    });
  } catch {
    throw new Error("doi.org could not be reached. Check the connection and try again.");
  }
  if (response.status === 404) throw new Error(`No publication is registered as ${doi}.`);
  if (!response.ok) throw new Error(`doi.org answered ${response.status} for ${doi}. Try again in a moment.`);
  const text = (await response.text()).trim();
  if (!parseEntry(text)) throw new Error(`The registry has no BibTeX entry for ${doi}.`);
  return text;
}

/** One BibTeX entry's type, key and fields (values without their outer braces or quotes), or null. */
export function parseEntry(text) {
  const head = /@\s*([a-z]+)\s*\{\s*([^,\s]*)\s*,/i.exec(text);
  if (!head) return null;
  const fields = [];
  let at = head.index + head[0].length;
  while (at < text.length) {
    const name = /^[\s,]*([A-Za-z][\w-]*)\s*=\s*/.exec(text.slice(at));
    if (!name) break;
    at += name[0].length;
    const open = text[at];
    let end = at;
    if (open === "{") {
      let depth = 0;
      for (; end < text.length; end++) {
        if (text[end] === "\\") { end++; continue; }
        if (text[end] === "{") depth++;
        else if (text[end] === "}" && --depth === 0) break;
      }
      if (end >= text.length) return null;
    } else if (open === '"') {
      let depth = 0;
      for (end = at + 1; end < text.length; end++) {
        if (text[end] === "\\") { end++; continue; }
        if (text[end] === "{") depth++;
        else if (text[end] === "}") depth--;
        else if (text[end] === '"' && depth === 0) break;
      }
    } else {
      while (end < text.length && !/[,}\s]/.test(text[end])) end++;
      fields.push({ name: name[1].toLowerCase(), value: text.slice(at, end), bare: true });
      at = end;
      continue;
    }
    fields.push({ name: name[1].toLowerCase(), value: text.slice(at + 1, end), bare: false });
    at = end + 1;
  }
  return fields.length ? { type: head[1].toLowerCase(), key: head[2], fields } : null;
}

/** Letters a citation key may hold, from a name in any European spelling. */
function keyPart(text) {
  return text.replace(/\\[a-zA-Z]+\s*|[{}\\"'`^~]/g, "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss").replace(/[øØ]/g, "o").replace(/[łŁ]/g, "l").replace(/[æÆ]/g, "ae").replace(/[^A-Za-z0-9]/g, "").toLowerCase();
}

const SMALL_WORDS = new Set(["a", "an", "the", "on", "of", "in", "for", "and", "to", "with", "from", "by", "at", "is", "are", "towards", "toward"]);

/** author + year + first word of the title, the key most people would write; made unique among `taken`. */
export function entryKey(entry, taken = new Set()) {
  const field = (name) => entry.fields.find((f) => f.name === name)?.value || "";
  const first = (field("author") || field("editor")).split(/\s+and\s+/)[0].trim();
  const family = keyPart(first.includes(",") ? first.split(",")[0] : first.split(/\s+/).at(-1) || "");
  const year = (/\d{4}/.exec(field("year") || field("date")) || [""])[0];
  const word = field("title").split(/[\s–—-]+/).map(keyPart).find((w) => w && !SMALL_WORDS.has(w)) || "";
  const base = `${family}${year}${word}` || "reference";
  if (!taken.has(base)) return base;
  for (let i = 0; ; i++) {
    const key = base + (i < 26 ? String.fromCharCode(98 + i) : String(i));
    if (!taken.has(key)) return key;
  }
}

/** The entry as a person would write it (header), under `key`. */
export function tidyEntry(entry, key) {
  const doi = entry.fields.find((f) => f.name === "doi");
  const lines = [];
  for (const { name, value, bare } of entry.fields) {
    const text = value.replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (name === "url" && doi && /^https?:\/\/(?:dx\.)?doi\.org\//i.test(text)) continue;
    if (name === "keywords" || name === "copyright") continue;
    if (name === "month") {
      const month = MONTHS.indexOf(text.slice(0, 3).toLowerCase());
      if (month >= 0) lines.push(["month", MONTHS[month]]);
      continue;
    }
    lines.push([name, bare && !/^\d+$/.test(text) ? `{${text}}` : `{${name === "pages" ? text.replace(/\s*[-–—]+\s*/g, "--") : escapeSpecials(name, text)}}`]);
  }
  const width = Math.max(...lines.map(([name]) => name.length));
  return `@${entry.type}{${key},\n${lines.map(([name, value]) => `  ${name.padEnd(width)} = ${value}`).join(",\n")}\n}\n`;
}

/** & % # and _ written plainly by a registry, which TeX would not take in text; a link's own characters are left. */
function escapeSpecials(name, text) {
  if (name === "doi" || name === "url") return text;
  return text.replace(/&amp;/g, "&").replace(/(^|[^\\])([&%#])/g, "$1\\$2").replace(/(\$[^$]*\$)|(^|[^\\])_/g, (whole, math, before) => (math ? whole : `${before}\\_`));
}

/** The key under which a .bib already holds this DOI, or null. */
export function keyOfDoi(bib, doi) {
  const wanted = doi.toLowerCase();
  for (const at of String(bib).matchAll(/@\s*[a-z]+\s*\{/gi)) {
    const entry = parseEntry(bib.slice(at.index));
    if (entry && entry.fields.some((f) => (f.name === "doi" || f.name === "url") && doiIn(f.value)?.toLowerCase() === wanted)) return entry.key;
  }
  return null;
}

/** A .bib with the entry after what it holds, a blank line between. */
export function appendEntry(bib, entry) {
  const text = String(bib || "");
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const kept = text.replace(/\s+$/, "");
  return (kept ? kept + eol + eol : "") + entry.replace(/\n/g, eol);
}

/** The .bib files a document's sources name, in order. */
export function bibFilesIn(text) {
  const names = [];
  const code = String(text).replace(/(^|[^\\])%.*$/gm, "$1");
  for (const m of code.matchAll(/\\(?:bibliography|addbibresource|addglobalbib)\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g)) {
    for (const name of m[1].split(",")) {
      const path = name.trim().replace(/^(?:\.\/)+/, "");
      if (path && !/^[a-z]+:/i.test(path) && !path.includes("\\")) names.push(/\.bib$/i.test(path) ? path : `${path}.bib`);
    }
  }
  return [...new Set(names)];
}
