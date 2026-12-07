// Turning a document's imports, and the files the log says are missing, into
// package names the machine can install.
//
// The prebuilt image carries the rest of the TeX distribution as a local
// package repository and, beside it, an owner map: one line per TeX resource
// file, its basename and the packages that ship it. spikes/tex/build-image.mjs
// writes it from the archives' own file lists, so it is a fact about the set
// rather than a table someone maintains. Two inputs feed the plan. The names a
// document imports directly -- \usepackage, \RequirePackage, \documentclass --
// can be installed before the first pass. The files the log reports missing --
// `File `foo.sty' not found`, and the font families a XeTeX or LuaLaTeX run
// names -- cover everything an import pulls in
// transitively, which is why they are the authority and the imports are only
// a head start.
//
// The map baked beside the image is not the only one. The page also fetches
// the TeX Live index served beside the app -- spikes/tex/tlnet/, written by
// tlnet.mjs -- and merges it over the baked one, so packages added to the
// mirror after the image was built are installable without rebuilding it.
// mergeInstallIndex and packagesToFetch below are that half: the merge, and
// the list of packages whose containers an install must fetch from the same
// origin before tlmgr can run. A machine built before the mirror keeps its
// baked APK index; those entries are already staged on its disk.
//
// Fonts a XeTeX or LuaLaTeX document names are a third input, read from the
// source like imports are. They cannot wait for a log to name them: a run
// that cannot find a family makes LuaTeX rebuild its whole font database
// looking for it, and under emulation that is minutes per attempt -- paid
// again after an install lands, because the rebuilt database predates it.
// texFonts below is that head start.

/** Extensions an import is looked up by: \usepackage and \documentclass are one lookup, two conventions. */
const IMPORT_EXTENSIONS = [".sty", ".cls"];

/**
 * Font extensions a name-only miss can resolve to. pdflatex misses name
 * files, but XeTeX and LuaLaTeX miss fonts by the family a document named --
 * `Lato`, not `Lato-Regular.ttf` -- and the owner map holds the file names,
 * so a family is matched against the stems of the font files it could be.
 */
const FONT_EXTENSIONS = [".ttf", ".otf", ".ttc", ".tfm", ".pfb", ".vf"];

/**
 * The owners of the font family `name`, as the map's font files spell it:
 * a stem equal to the name, or continuing past it with `-` or `.` --
 * Lato has Lato-Regular.ttf and Lato-Bold.ttf, and the stem is Lato-Regular.
 * A family's spaces are not in its files' names (a PostScript name has
 * none): "Inria Sans" is InriaSans-Regular.otf, "Fira Mono" FiraMono-Bold.otf,
 * "TeX Gyre Termes" texgyretermes-regular.otf. Matched with its spaces only,
 * neither of the poster's two families was ever installed. First match in
 * map order, which is alphabetical, so the choice is deterministic.
 */
function fontOwners(map, name) {
  const needles = familyNeedles(name);
  for (const [base, owners] of map) {
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || !FONT_EXTENSIONS.includes(base.slice(dot).toLowerCase())) continue;
    if (stemOf(base.slice(0, dot), needles)) return owners;
  }
  return null;
}

/** A family as file stems spell it: lowercase, with its spaces and without. */
function familyNeedles(name) {
  return [...new Set([name.toLowerCase(), name.toLowerCase().replace(/\s+/g, "")])];
}

/** Whether a file stem is one of the family's: equal, or continued with `-` or `.`. */
function stemOf(stem, needles) {
  const lower = stem.toLowerCase();
  return needles.some((needle) => lower === needle || lower.startsWith(`${needle}-`) || lower.startsWith(`${needle}.`));
}

/**
 * The OpenType and TrueType files the owner map lists for a font family, by
 * fontOwners()'s stem match: what the XeLaTeX lane asks the machine for when
 * a document names a family its engine has no file of (BusyTeX's XeTeX).
 * Which of them is the family's regular or bold face the files say
 * themselves (src/tex/opentype.js), so all of them are asked for.
 *
 * @returns {string[]} file basenames, in the map's order
 */
export function familyFiles(map, family) {
  const needles = familyNeedles(family);
  const files = [];
  for (const base of map.keys()) {
    const dot = base.lastIndexOf(".");
    if (dot > 0 && /^\.(?:otf|ttf)$/i.test(base.slice(dot)) && stemOf(base.slice(0, dot), needles)) files.push(base);
  }
  return files;
}

/**
 * Parse the owner map: `basename package [package...]` per line, `#` comments.
 *
 * @param {string} text
 * @returns {Map<string, string[]>} file basename -> package names, first listed first
 */
export function parseOwnerMap(text) {
  const map = new Map();
  for (const line of (text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const [file, ...owners] = trimmed.split(/\s+/);
    if (!file || !owners.length) continue;
    map.set(file, owners);
  }
  return map;
}

/**
 * Every file of the font packages that own these files, from the owner map,
 * which lists a package's fonts, metrics and maps as well as its .sty. A font
 * package is more than the file a source names: lato.sty is no use without
 * its .fd files -- whose absence LaTeX only warns about, while it sets
 * another font -- and those need their .tfm, .vf, .pfb, .enc and .map.
 * `isFontPackage` says which owners count (the page's: a TeX Live package
 * with map files); any other package's files are taken a name at a time, as
 * sources ask for them.
 *
 * @param {Map<string, string[]>} map from parseOwnerMap
 * @param {(pkg: string) => boolean} isFontPackage
 * @param {Iterable<string>} names files already in hand
 * @returns {string[]} every file of those packages, sorted, these names included
 */
export function fontPackageFiles(map, isFontPackage, names) {
  const packages = new Set();
  for (const name of names) {
    for (const owner of (map && map.get(name)) || []) if (isFontPackage(owner)) packages.add(owner);
  }
  if (!packages.size) return [];
  const files = [];
  for (const [file, owners] of map) if (owners.some((owner) => packages.has(owner))) files.push(file);
  return files.sort();
}

/**
 * The names a .tex source imports: \usepackage{...} and \RequirePackage{...}
 * with an optional [options] argument, and \documentclass{...}, in the order
 * they appear on the page.
 *
 * Commented-out lines are stripped before the scan, so a commented import does
 * not install what it mentions. Names are returned in first-seen order,
 * deduplicated; anything that is not a plain package-name shape is skipped
 * rather than guessed at.
 *
 * @returns {string[]}
 */
export function texImports(text) {
  const stripped = (text || "").replace(/(^|[^\\])%.*$/gm, "$1");
  const names = [];
  const seen = new Set();
  const add = (raw) => {
    for (const part of raw.split(",")) {
      const name = part.trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  };
  for (const m of stripped.matchAll(
    /\\(?:usepackage|RequirePackage|documentclass)\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/g
  )) {
    add(m[1]);
  }
  return names;
}

/**
 * The font families a .tex source names: \setmainfont, \setsansfont,
 * \setmonofont, \setmathfont, \newfontfamily, \newfontface and \fontspec,
 * each with an optional [options] argument between the command and the name.
 * Families can contain spaces ("EB Garamond"); a braced argument that still
 * looks like markup or an option list is skipped rather than guessed at.
 * Commented-out lines are stripped the way texImports strips them.
 *
 * @returns {string[]}
 */
export function texFonts(text) {
  const stripped = (text || "").replace(/(^|[^\\])%.*$/gm, "$1");
  const names = [];
  const seen = new Set();
  const add = (raw) => {
    const name = (raw || "").trim();
    if (!name || /[\\{}=]/.test(name)) return;
    if (seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };
  for (const m of stripped.matchAll(
    /\\(?:setmainfont|setsansfont|setmonofont|setmathfont|newfontfamily|newfontface|fontspec)\s*(?:\\[A-Za-z@]+\s*)?(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/g
  )) {
    add(m[1]);
  }
  return names;
}

/**
 * The style files biblatex will load for a source's options: `style=x` is
 * x.bbx and x.cbx, `bibstyle=x` x.bbx, `citestyle=x` x.cbx, set in
 * \usepackage[...]{biblatex} or \ExecuteBibliographyOptions. A style is a
 * pair of files the way a package is a .sty, and the installer looked at
 * package names alone: the Inria poster's `style=apa` stopped on biblatex's
 * "Style 'apa' not found" with biblatex-apa installable from the mirror.
 * The styles biblatex ships with itself are on the disk with it, and the
 * planner passes over names the machine already has.
 *
 * @returns {string[]} file names, e.g. ["apa.bbx", "apa.cbx"]
 */
export function texBiblatexStyles(text) {
  const code = (text || "").replace(/(^|[^\\])%.*$/gm, "$1");
  const lists = [
    ...[...code.matchAll(/\\(?:usepackage|RequirePackage)\s*\[([^\]]*)\]\s*\{biblatex\}/g)].map((m) => m[1]),
    ...[...code.matchAll(/\\ExecuteBibliographyOptions\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/g)].map((m) => m[1])
  ];
  const files = [];
  for (const list of lists) {
    for (const m of list.matchAll(/(?:^|,)\s*(style|bibstyle|citestyle)\s*=\s*\{?\s*([A-Za-z0-9._-]+)\s*\}?/g)) {
      const exts = m[1] === "style" ? [".bbx", ".cbx"] : m[1] === "bibstyle" ? [".bbx"] : [".cbx"];
      for (const ext of exts) if (!files.includes(`${m[2]}${ext}`)) files.push(`${m[2]}${ext}`);
    }
  }
  return files;
}

/**
 * The language definition files babel will load for a source: each option of
 * \usepackage[...]{babel} that can be a language name, the language of a
 * `main=`, and -- in a source that loads babel -- the class's options, which
 * are global and which babel takes its languages from too
 * (\documentclass[spanish]{article}). A language is its .ldf the way a
 * package is its .sty, and most of them come in a babel-<language> package of
 * their own: the ETSII thesis template's spanish.ldf is babel-spanish, in
 * neither BusyTeX's packs nor the image, and the first pass of each lane
 * failed on it before the log named it. babel's own keys and a class's
 * paper, size and layout options are left out; a language modifier
 * (es-tabla) has a hyphen and is too. What is left and is not a language
 * costs a lookup that finds nothing, quiet as an unknown import is.
 *
 * @returns {string[]} file names, e.g. ["spanish.ldf"]
 */
export function texBabelLanguages(text) {
  const code = (text || "").replace(/(^|[^\\])%.*$/gm, "$1");
  const babel = [...code.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g)]
    .filter((m) => m[2].split(",").some((name) => name.trim() === "babel"));
  if (!babel.length) return [];
  const options = babel.flatMap((m) => (m[1] || "").split(","));
  for (const m of code.matchAll(/\\documentclass\s*\[([^\]]*)\]/g)) options.push(...m[1].split(","));
  const files = [];
  for (const raw of options) {
    let option = raw.trim();
    const main = option.match(/^main\s*=\s*([A-Za-z]+)$/);
    if (main) option = main[1];
    else if (option.includes("=")) continue;
    if (!/^[A-Za-z]+$/.test(option) || BABEL_KEYS.has(option) || CLASS_OPTION.test(option)) continue;
    const file = `${option}.ldf`;
    if (!files.includes(file)) files.push(file);
  }
  return files;
}

/** babel's own option names, which are not languages. */
const BABEL_KEYS = new Set([
  "KeepShorthandsActive", "activeacute", "activegrave", "noconfigs", "base", "silent",
  "showlanguages", "nocase", "debug", "import", "provide", "safe", "math", "headfoot"
]);

/** A class's own options: paper, size, sides, columns, drafts, numbering. */
const CLASS_OPTION = /^(?:\w*paper|\d+pt|oneside|twoside|onecolumn|twocolumn|draft|final|landscape|portrait|titlepage|notitlepage|openright|openany|openbib|leqno|fleqn|journal|conference|compsoc|technote|peerreview|letterpaper|executivepaper|legalpaper|handout|notes)$/;

/**
 * Which packages a set of needs resolves to, and which the map cannot explain.
 *
 * An import is looked up as foo.sty then foo.cls; a missing file is looked up
 * by the exact name the log recorded, and a missing entry that is not a path
 * -- a font family a XeTeX or LuaLaTeX log named -- against the font files'
 * stems. One package can serve many files and one
 * line can name several packages -- the first listed is installed, and the rest
 * stay in the map as the record of where the file could also have come from.
 * With an installable set, an earlier owner the repository does not carry is
 * skipped for a later one it does: installed packages cannot be installed
 * again, so preferring one is only choosing a failure. A missing file the map
 * cannot explain -- or can only explain with packages the repository does not
 * carry -- is reported unresolved rather than guessed at; that is left to the
 * compile's own error output. An import the map does not know is not reported
 * at all: imports name the document's own classes and files alongside
 * packages, and most of them are already on the disk.
 *
 * @param {Object} options
 * @param {Map<string, string[]>} options.map from parseOwnerMap
 * @param {string[]} [options.imports] from texImports
 * @param {string[]} [options.fonts] from texFonts
 * @param {string[]} [options.files] file names a source will load, as
 *   texBiblatexStyles() finds them: quiet when unknown, like imports
 * @param {string[]} [options.missingFiles] from the parsed log
 * @param {Set<string>} [options.installable] package names the repository carries
 * @returns {{packages: string[], reasons: Map<string, string[]>, unresolved: string[]}}
 */
export function planInstall({ map, imports = [], fonts = [], files = [], missingFiles = [], installable = null } = {}) {
  const packages = [];
  const reasons = new Map();
  const add = (pkg, why) => {
    if (!reasons.has(pkg)) {
      reasons.set(pkg, []);
      packages.push(pkg);
    }
    const list = reasons.get(pkg);
    if (!list.includes(why)) list.push(why);
  };
  const pick = (owners) =>
    installable ? (owners.find((pkg) => installable.has(pkg)) || null) : owners[0];

  // A name is looked up as an exact file first, then -- when it has no path
  // in it -- against the stems of the font files the map lists, because a
  // document names families and the map holds file names.
  const resolveName = (name) =>
    map.get(name) || (name.includes("/") ? null : fontOwners(map, name));

  const unresolved = [];
  if (map) {
    for (const name of imports) {
      const owners = IMPORT_EXTENSIONS
        .map((ext) => map.get(`${name}${ext}`))
        .find(Boolean);
      const owner = owners && pick(owners);
      if (owner) add(owner, name);
    }
    // A family the map cannot explain stays quiet, the way an unknown import
    // does: the log path below will name it again if it really is missing.
    for (const name of fonts) {
      const owners = resolveName(name);
      const owner = owners && pick(owners);
      if (owner) add(owner, name);
    }
    for (const name of files) {
      const owners = map.get(name);
      const owner = owners && pick(owners);
      if (owner) add(owner, name);
    }
    for (const file of missingFiles) {
      const owners = resolveName(file);
      if (!owners) { unresolved.push(file); continue; }
      const owner = pick(owners);
      if (!owner) { unresolved.push(file); continue; }
      add(owner, file);
    }
  } else {
    unresolved.push(...missingFiles);
  }

  return { packages, reasons, unresolved };
}

/**
 * Merge the TeX Live index served beside the app over the one baked into the
 * machine's disk.
 *
 * Per package the served entry wins -- it is the fresher one, and it covers
 * what tlnet.mjs added to the mirror after the image was built. The owner map
 * merges by basename instead: the disk's owners keep their order and the
 * served copy only adds owners a line did not already name, because a new
 * package can share a basename with an old one without displacing it, and
 * planInstall's own order is the one it has been resolving against. staged is
 * the set of package names whose bytes the machine already carries, so an
 * install knows what still has to be fetched. Either input may be null: a
 * machine with no baked repository, or a deployment where the served index
 * 404s.
 *
 * @param {{map: Map, repo: Map}|null} disk from the disk's owner.map and repo.json
 * @param {{map: Map, repo: Map}|null} served from spikes/tex/tlnet/
 * @returns {{map: Map<string, string[]>, repo: Map, staged: Set<string>}}
 */
export function mergeInstallIndex(disk, served) {
  const staged = new Set(disk ? disk.repo.keys() : []);
  const repo = new Map(disk ? disk.repo : []);
  if (served) for (const [name, entry] of served.repo) repo.set(name, entry);

  const map = new Map();
  const mergeOwners = (entries) => {
    for (const [base, owners] of entries) {
      const existing = map.get(base);
      if (!existing) { map.set(base, [...owners]); continue; }
      for (const owner of owners) if (!existing.includes(owner)) existing.push(owner);
    }
  };
  if (disk) mergeOwners(disk.map);
  if (served) mergeOwners(served.map);

  return { map, repo, staged };
}

/**
 * Which index entries each lane may take. `installable` is the machine's:
 * a package the image already installed (`image: true`, spikes/tex/tlnet.mjs)
 * is left out, since Alpine put it there and tlmgr's own database does not
 * know it, so tlmgr would install it a second time onto the user's disk.
 * `unpackable` is the tab's: every TeX Live container, the image's packages
 * included, because a session without the machine has no tree to read them
 * from (algorithm.sty, IEEEtran.cls and acmart.cls among them).
 *
 * @param {Map<string, {tl?: boolean, file?: string, image?: boolean}>} repo
 * @returns {{installable: Set<string>, unpackable: Set<string>}}
 */
export function installSets(repo) {
  const installable = new Set();
  const unpackable = new Set();
  for (const [name, entry] of repo || []) {
    if (!entry || !entry.image) installable.add(name);
    if (entry && entry.tl && entry.file) unpackable.add(name);
  }
  return { installable, unpackable };
}

/**
 * Which repository packages an install must fetch first: the names asked for,
 * closed over their in-repository dependencies the same way installFromRepo
 * closes them, minus whatever the machine already carries. Dependencies come
 * out before the packages that need them; a package that is staged has its
 * dependencies staged too, so only the genuinely missing bytes are listed.
 *
 * @param {string[]} names package names to install
 * @param {Map<string, {deps?: string[]}>} repo the merged repository index
 * @param {Set<string>} staged names whose bytes are already on the disk
 * @returns {string[]}
 */
export function packagesToFetch(names, repo, staged) {
  const pending = [];
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    const entry = repo && repo.get(name);
    if (!entry) return;
    for (const dep of entry.deps || []) visit(dep);
    if (!staged.has(name)) pending.push(name);
  };
  for (const name of names || []) visit(name);
  return pending;
}
