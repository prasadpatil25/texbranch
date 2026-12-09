// Tests for turning a document's imports and the log's missing files into the
// packages a machine can install.
//
// Everything here is a pure function over facts the image builder wrote down:
// the owner map is `basename package [package...]` lines and the imports come
// from a .tex source's own text, so the fixtures are real lines in those
// formats rather than captured output.
//
// Run with: node src/test-tex-packages.mjs

import { parseOwnerMap, texImports, texFonts, planInstall, mergeInstallIndex, installSets, packagesToFetch, fontPackageFiles, familyFiles, texBiblatexStyles, texBabelLanguages } from "./tex/packages.js";
import { baseGeometry, bootState, stateUrl, IMAGE, PROFILE } from "./tex/profile.js";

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

console.log("\nthe owner map parses as what the archives said");
{
  const map = parseOwnerMap([
    "# the files TeX looks up, and the packages that ship them",
    "",
    "article.cls texmf-dist-latex-base",
    "babel.sty texmf-dist-latex-base texmf-dist-langgerman",
    "ngerman.ldf texmf-dist-langgerman",
    "orphan.sty",
    "  padded.def   texmf-dist-one\ttmfd-two  ",
    "crlf.cls texmf-dist-crlf"
  ].join("\r\n"));

  eq("comments and blanks are not entries", map.size, 5);
  eq("one owner is a one-element list", map.get("article.cls"), ["texmf-dist-latex-base"]);
  eq("several owners keep their order", map.get("babel.sty"),
     ["texmf-dist-latex-base", "texmf-dist-langgerman"]);
  eq("a line naming no owner is skipped", map.has("orphan.sty"), false);
  eq("whitespace collapses either side", map.get("padded.def"), ["texmf-dist-one", "tmfd-two"]);
  eq("empty text is an empty map", parseOwnerMap("").size, 0);
}

console.log("\nimports are read from the document, and only the document");
{
  const source = [
    "\\documentclass[11pt]{article}",
    "% \\usepackage{commentedout}",
    "  % \\usepackage{indentedcomment}",
    "\\usepackage{amsmath, amssymb}",
    "\\usepackage[ngerman]{babel}",
    "\\usepackage  {spaced}",
    "\\RequirePackage{tikz}",
    "\\usepackage{amsmath}",
    "\\usepackage{bad name}",
    "100\\% coverage with \\usepackage{afterpercent}"
  ].join("\n");

  eq("each name once, in first-seen order", texImports(source),
     ["article", "amsmath", "amssymb", "babel", "spaced", "tikz", "afterpercent"]);
  eq("a comment hides its import", texImports("% \\usepackage{hidden}"), []);
  eq("an escaped percent does not start a comment",
     texImports("50\\% \\usepackage{visible}"), ["visible"]);
  eq("documentclass is an import too", texImports("\\documentclass{book}"), ["book"]);
  eq("no imports is no names",
     texImports("\\begin{document}Hello.\\end{document}"), []);
}

console.log("\na need resolves to the first package that can serve it");
{
  const map = parseOwnerMap([
    "babel.sty texmf-dist-latex-base texmf-dist-langgerman",
    "ngerman.ldf texmf-dist-langgerman",
    "book.cls texmf-dist-latex-base",
    "custom.cls papers-classes"
  ].join("\n"));

  const plan = planInstall({
    map, imports: ["babel", "book", "unknownthing"],
    missingFiles: ["ngerman.ldf", "mystery.sty"]
  });

  eq("imports and files resolve, deduplicated, in order",
     plan.packages, ["texmf-dist-latex-base", "texmf-dist-langgerman"]);
  eq("the reasons carry every need a package serves",
     Object.fromEntries(plan.reasons),
     { "texmf-dist-latex-base": ["babel", "book"], "texmf-dist-langgerman": ["ngerman.ldf"] });

  check("a missing file the map cannot explain is unresolved",
        plan.unresolved.includes("mystery.sty"), JSON.stringify(plan.unresolved));
  check("an unknown import is not: imports name the document's own files too",
        !plan.unresolved.includes("unknownthing"), JSON.stringify(plan.unresolved));

  const aClass = planInstall({ map, imports: ["custom"] });
  eq("a .cls is found when no .sty exists", aClass.packages, ["papers-classes"]);

  const noMap = planInstall({ map: null, missingFiles: ["x.sty"] });
  eq("with no map every missing file is unresolved", noMap.unresolved, ["x.sty"]);
  eq("and nothing is planned", noMap.packages, []);
}

console.log("\na font a log names resolves through the files it could be");
{
  const map = parseOwnerMap([
    "Lato-Regular.ttf texmf-dist-lato",
    "Lato-Bold.ttf texmf-dist-lato",
    "lato.sty texmf-dist-lato",
    "lato.map texmf-dist-lato",
    "FontAwesome5Free-Regular.otf texmf-dist-fontawesome5",
    "LinLibertine_R.otf texmf-dist-libertine"
  ].join("\n"));

  const plan = planInstall({ map, missingFiles: ["Lato"] });
  eq("a family resolves to the package shipping its files",
     plan.packages, ["texmf-dist-lato"]);
  eq("and the reason is the name the log recorded",
     Object.fromEntries(plan.reasons), { "texmf-dist-lato": ["Lato"] });

  eq("the engine's casing does not have to match the map's",
     planInstall({ map, missingFiles: ["lato"] }).packages, ["texmf-dist-lato"]);
  eq("a stem continuing with a dash matches",
     planInstall({ map, missingFiles: ["FontAwesome5Free"] }).packages,
     ["texmf-dist-fontawesome5"]);
  eq("a stem continuing with an underscore does not",
     planInstall({ map, missingFiles: ["LinLibertine"] }).unresolved, ["LinLibertine"]);

  eq("an exact file name still wins over any stem",
     planInstall({ map, missingFiles: ["lato.sty"] }).packages, ["texmf-dist-lato"]);
  eq("a path-shaped miss is not treated as a family",
     planInstall({ map, missingFiles: ["fonts/truetype/Lato"] }).unresolved,
     ["fonts/truetype/Lato"]);

  eq("the two lines one miss produces install once",
     planInstall({ map, missingFiles: ["Lato", "Lato"] }).packages, ["texmf-dist-lato"]);
}

console.log("\nthe fonts a document names are read from it, before the pass");
{
  const source = [
    "\\usepackage{fontspec}",
    "% \\setmainfont{Commented}",
    "  % \\newfontfamily\\commentedfont{AlsoCommented}",
    "\\setmainfont[Ligatures=TeX]{Lato}",
    "\\setsansfont{Fira Sans}",
    "\\setmonofont{Inconsolata}",
    "\\newfontfamily\\headingfont{Lato}",
    "\\newfontface\\fa{AFont}",
    "\\fontspec{EB Garamond}",
    "\\setmathfont{Latin Modern Math}",
    "100\\% \\fontspec{afterpercent}"
  ].join("\n");

  eq("each family once, in first-seen order", texFonts(source),
     ["Lato", "Fira Sans", "Inconsolata", "AFont", "EB Garamond", "Latin Modern Math", "afterpercent"]);
  eq("an options argument sits between the command and the name",
     texFonts("\\setmainfont[UprightFont=*-Regular]{Lato}"), ["Lato"]);
  eq("a comment hides its font", texFonts("% \\setmainfont{Hidden}"), []);
  eq("an escaped percent does not start a comment",
     texFonts("50\\% \\setmainfont{Visible}"), ["Visible"]);
  eq("no fonts is no names",
     texFonts("\\begin{document}Hello.\\end{document}"), []);
}
{
  const map = parseOwnerMap([
    "Lato-Regular.ttf texmf-dist-lato",
    "Lato-Bold.ttf texmf-dist-lato",
    "lato.sty texmf-dist-lato",
    "FontAwesome5Free-Regular.otf texmf-dist-fontawesome5"
  ].join("\n"));

  const plan = planInstall({ map, fonts: ["Lato", "FontAwesome5Free", "Unknown Family"] });
  eq("a family resolves like a font the log would name",
     plan.packages, ["texmf-dist-lato", "texmf-dist-fontawesome5"]);
  eq("and the reason is the family the document asked for",
     Object.fromEntries(plan.reasons),
     { "texmf-dist-lato": ["Lato"], "texmf-dist-fontawesome5": ["FontAwesome5Free"] });
  eq("an unknown family stays quiet", plan.unresolved, []);

  const both = planInstall({ map, imports: ["lato"], fonts: ["Lato"] });
  eq("an import and a font naming the same package install once",
     both.packages, ["texmf-dist-lato"]);
  eq("with both reasons recorded", Object.fromEntries(both.reasons),
     { "texmf-dist-lato": ["lato", "Lato"] });
}
{
  // A family's spaces are not in its files' names. The Inria poster names
  // "Inria Sans" and "Fira Mono"; their files are InriaSans-*.otf and
  // FiraMono-*.otf, and matched with the spaces neither was ever installed.
  const map = parseOwnerMap([
    "FiraMono-Bold-sup-lgr--base.tfm fira",
    "FiraMono-Regular.otf fira",
    "InriaSans-Regular.otf inriafonts",
    "texgyretermes-regular.otf tex-gyre",
    "inria.sty notafont"
  ].join("\n"));
  const plan = planInstall({ map, fonts: ["Inria Sans", "Fira Mono", "TeX Gyre Termes"] });
  eq("a family with spaces resolves to the files that drop them",
     plan.packages, ["inriafonts", "fira", "tex-gyre"]);
  eq("and the reason is the family as the document spelled it",
     Object.fromEntries(plan.reasons),
     { inriafonts: ["Inria Sans"], fira: ["Fira Mono"], "tex-gyre": ["TeX Gyre Termes"] });
  const logged = planInstall({ map, missingFiles: ["Inria Sans"] });
  eq("the same for a family the log names", logged.packages, ["inriafonts"]);
  eq("a family no font file spells stays quiet",
     planInstall({ map, fonts: ["Inria Serif Display"] }).packages, []);
}
{
  // The files a family's faces could be in: its OpenType and TrueType files
  // alone, by the same stem match; metrics and virtual fonts are pdfTeX's.
  const map = parseOwnerMap([
    "FiraMono-Bold-sup-lgr--base.tfm fira",
    "FiraMono-Bold.otf fira",
    "FiraMono-Regular.otf fira",
    "FiraMonoX-Regular.otf other",
    "FiraSans-Regular.otf fira",
    "InriaSans-Regular.otf inriafonts",
    "InriaSans-Regular.ttf inriafonts",
    "InriaSerif-Regular.otf inriafonts"
  ].join("\n"));
  eq("a family's font files, by its name with or without spaces",
     familyFiles(map, "Fira Mono"), ["FiraMono-Bold.otf", "FiraMono-Regular.otf"]);
  eq("both formats where a package ships both", familyFiles(map, "Inria Sans"), ["InriaSans-Regular.otf", "InriaSans-Regular.ttf"]);
  eq("and none for a family it does not list", familyFiles(map, "Lato"), []);
}

console.log("\na biblatex style is its files");
{
  // The Inria poster's style=apa stopped on biblatex's "Style 'apa' not
  // found", with biblatex-apa installable from the mirror all along.
  eq("style= is the pair, bibstyle= and citestyle= one each",
     texBiblatexStyles("\\usepackage[backend=biber, style=apa, citestyle={authoryear-comp}]{biblatex}\n" +
                       "\\ExecuteBibliographyOptions{bibstyle=ieee}\n"),
     ["apa.bbx", "apa.cbx", "authoryear-comp.cbx", "ieee.bbx"]);
  eq("only biblatex's options count", texBiblatexStyles("\\usepackage[style=fancy]{caption}\n"), []);
  eq("and a commented line does not", texBiblatexStyles("% \\usepackage[style=apa]{biblatex}\n"), []);
  const map = parseOwnerMap(["apa.bbx biblatex-apa", "apa.cbx biblatex-apa"].join("\n"));
  const plan = planInstall({ map, files: texBiblatexStyles("\\usepackage[style=apa]{biblatex}") });
  eq("the planner installs the style's package", plan.packages, ["biblatex-apa"]);
  eq("and a style the machine already has stays quiet",
     planInstall({ map, files: ["numeric.bbx", "numeric.cbx"] }), { packages: [], reasons: new Map(), unresolved: [] });
}

console.log("\na babel language is its .ldf");
{
  // The ETSII thesis template: \usepackage[spanish,es-tabla]{babel} under
  // \documentclass[a4paper, 11pt, spanish, twoside]{article}. spanish.ldf is
  // babel-spanish, which neither BusyTeX's packs nor the image carries.
  const etsii = "\\documentclass[a4paper, 11pt, spanish, twoside]{article}\n" +
    "\\usepackage[utf8]{inputenc}\n\\usepackage[spanish,es-tabla]{babel}\n";
  eq("the language, once, without the class's own options or the modifier",
     texBabelLanguages(etsii), ["spanish.ldf"]);
  eq("main= names a language, babel's keys do not",
     texBabelLanguages("\\usepackage[english, main=ngerman, shorthands=off, KeepShorthandsActive]{babel}"),
     ["english.ldf", "ngerman.ldf"]);
  eq("a class's languages count only where babel is loaded",
     texBabelLanguages("\\documentclass[spanish]{article}\n\\usepackage{geometry}\n"), []);
  eq("and babel loaded beside other packages still is",
     texBabelLanguages("\\documentclass[french]{article}\n\\usepackage{amsmath,babel}\n"), ["french.ldf"]);
  eq("a commented babel is not", texBabelLanguages("% \\usepackage[spanish]{babel}\n"), []);
  const map = parseOwnerMap(["spanish.ldf babel-spanish"].join("\n"));
  const plan = planInstall({ map, files: texBabelLanguages(etsii) });
  eq("the planner installs the language's package", plan.packages, ["babel-spanish"]);
}

console.log("\nwhen only some owners are installable, the repository decides");
{
  const map = parseOwnerMap([
    "babel.sty texmf-dist-latex texmf-dist-langgerman",
    "ngerman.ldf texmf-dist-latex"
  ].join("\n"));

  const plan = planInstall({
    map, imports: ["babel"], missingFiles: ["ngerman.ldf"],
    installable: new Set(["texmf-dist-langgerman"])
  });
  eq("an earlier owner the repository does not carry is skipped",
     plan.packages, ["texmf-dist-langgerman"]);
  check("a file only an uncarried package could serve is unresolved rather than a doomed install",
        plan.unresolved.includes("ngerman.ldf"), JSON.stringify(plan.unresolved));

  const without = planInstall({
    map, imports: ["babel"], missingFiles: ["ngerman.ldf"]
  });
  eq("with no installable set the map's own order stands",
     without.packages, ["texmf-dist-latex"]);
  eq("and nothing is unresolved", without.unresolved, []);
}

console.log("\nthe served index merges over the one on the disk");
{
  const disk = {
    map: parseOwnerMap([
      "lato.map texmf-dist-other",
      "article.cls texmf-dist-latex-base"
    ].join("\n")),
    repo: new Map(Object.entries({
      "texmf-dist-fontawesome5":
        { file: "texmf-dist-fontawesome5-2024.0-r0.apk", deps: [], maps: true, mapFiles: ["m"] },
      "texmf-dist-pstricks":
        { file: "texmf-dist-pstricks-2024.0-r5.apk", deps: ["texmf-dist-plaingeneric"], maps: true, mapFiles: ["p"] },
      "texmf-dist-plaingeneric":
        { file: "texmf-dist-plaingeneric-2024.0-r5.apk", deps: [], maps: true, mapFiles: ["g"] }
    }))
  };
  const served = {
    map: parseOwnerMap([
      "lato.sty texmf-dist-lato",
      "lato.map texmf-dist-lato",
      "article.cls texmf-dist-latex-base"
    ].join("\n")),
    repo: new Map(Object.entries({
      "texmf-dist-lato":
        { file: "texmf-dist-lato-2024.0-r0.apk", deps: [], maps: true, mapFiles: ["l"] },
      "texmf-dist-pstricks":
        { file: "texmf-dist-pstricks-2024.0-r9.apk", deps: ["texmf-dist-plaingeneric"], maps: true, mapFiles: ["p"] }
    }))
  };

  const merged = mergeInstallIndex(disk, served);
  eq("the served index adds the packages the image does not carry",
     [...merged.repo.keys()].sort(),
     ["texmf-dist-fontawesome5", "texmf-dist-lato", "texmf-dist-plaingeneric", "texmf-dist-pstricks"]);
  eq("a package both indexes carry takes the served entry",
     merged.repo.get("texmf-dist-pstricks").file, "texmf-dist-pstricks-2024.0-r9.apk");
  eq("staged is what the disk carries",
     [...merged.staged].sort(),
     ["texmf-dist-fontawesome5", "texmf-dist-plaingeneric", "texmf-dist-pstricks"]);
  eq("a shared basename keeps the disk's owner order",
     merged.map.get("lato.map"), ["texmf-dist-other", "texmf-dist-lato"]);
  eq("a basename only the served map names is added",
     merged.map.get("lato.sty"), ["texmf-dist-lato"]);
  eq("a line the served map repeats does not duplicate owners",
     merged.map.get("article.cls"), ["texmf-dist-latex-base"]);

  eq("only the un-staged package is fetched",
     packagesToFetch(["texmf-dist-lato"], merged.repo, merged.staged), ["texmf-dist-lato"]);
  eq("naming a package twice still fetches it once",
     packagesToFetch(["texmf-dist-lato", "texmf-dist-lato"], merged.repo, merged.staged),
     ["texmf-dist-lato"]);
  eq("a dependency not on the disk comes along",
     packagesToFetch(["texmf-dist-pstricks"], merged.repo, new Set(["texmf-dist-pstricks"])),
     ["texmf-dist-plaingeneric"]);
  eq("a staged package needs nothing fetched",
     packagesToFetch(["texmf-dist-pstricks"], merged.repo, merged.staged), []);

  const alone = mergeInstallIndex(disk, null);
  eq("with no served index the disk's own is the whole story",
     [...alone.repo.keys()].sort(),
     ["texmf-dist-fontawesome5", "texmf-dist-plaingeneric", "texmf-dist-pstricks"]);
  eq("and everything on it is staged", alone.staged.size, 3);

  const servedOnly = mergeInstallIndex(null, served);
  eq("a served index alone can still install",
     [...servedOnly.repo.keys()].sort(), ["texmf-dist-lato", "texmf-dist-pstricks"]);
  eq("with nothing staged", servedOnly.staged.size, 0);
  eq("so nothing is ruled out of the fetch",
     packagesToFetch(["texmf-dist-lato"], servedOnly.repo, servedOnly.staged), ["texmf-dist-lato"]);

  const neither = mergeInstallIndex(null, null);
  eq("no indexes at all is an empty merge",
     [neither.map.size, neither.repo.size, neither.staged.size], [0, 0, 0]);
}

console.log("\nthe disk's origin is decided once and then remembered");
{
  const existing = { diskSize: 1879048192, base: PROFILE.base, baseIsBlank: true };

  eq("an existing branch keeps its geometry even when an image appears",
     baseGeometry({ existing, imageBytes: 2684354560 }),
     { diskSize: 1879048192, base: PROFILE.base, baseIsBlank: true, baseId: null });
  eq("a new branch takes the image's size and origin",
     baseGeometry({ imageBytes: 2684354560 }),
     { diskSize: 2684354560, base: IMAGE.url, baseIsBlank: false, baseId: null });
  eq("with no image a new branch is zeros",
     baseGeometry({}),
     { diskSize: PROFILE.diskMb * 1024 * 1024, base: PROFILE.base, baseIsBlank: true, baseId: null });
  eq("the image's base is recorded, not baked",
     baseGeometry({ imageBytes: 4096 }).base, IMAGE.url);

  // The URL is not the identity: a rebuild changes the bytes under the same
  // path, and a branch keeps the identity of the image it was born from.
  const born = { diskSize: 2684354560, base: IMAGE.url, baseIsBlank: false, baseId: "sha-a" };
  eq("a branch remembers which build it came from",
     baseGeometry({ existing: born, imageBytes: 2684354560, imageId: "sha-b" }).baseId, "sha-a");
  eq("a new branch records the build it is being given",
     baseGeometry({ imageBytes: 2684354560, imageId: "sha-b" }).baseId, "sha-b");
  eq("an unreadable identity is unknown, not matching",
     baseGeometry({ imageBytes: 2684354560 }).baseId, null);
}

console.log("\nrestoring the image's saved machine instead of booting");
{
  // A saved machine is the whole machine: it has to be restored by the v86
  // build that saved it (a mismatch is fatal inside v86's init), into the
  // same memory and disk geometry, and only over the served image.
  const record = { v86: "v86 version: 0.5.445+gb0d8f2c", memoryMb: PROFILE.ramMb, diskBytes: 2684354560, bytes: 24054491 };
  const here = { version: record.v86, ramMb: PROFILE.ramMb, diskBytes: 2684354560, onImage: true, servedBytes: 24054491 };
  check("a record that is this page's is restored", bootState(record, here));
  check("not by another v86 build", !bootState(record, { ...here, version: "v86 version: 0.5.400" }));
  check("nor when the build cannot be read", !bootState(record, { ...here, version: null }));
  check("not into other memory", !bootState(record, { ...here, ramMb: 512 }));
  check("not over another disk geometry", !bootState(record, { ...here, diskBytes: 1792 * 1048576 }));
  check("not on a blank disk or another base", !bootState(record, { ...here, onImage: false }));
  // v86 retries a missing file forever, so a state not served whole is not tried.
  check("not when the file is not served", !bootState(record, { ...here, servedBytes: null }));
  check("nor served at another size", !bootState(record, { ...here, servedBytes: 1000 }));
  check("and never without a record", !bootState(null, here) && !bootState(undefined, here));
  // The asset host serves the state as immutable: each state is fetched at
  // the content-named file its record gives, never a path of the record's choosing.
  eq("the state is fetched under the name its record gives", stateUrl({ file: "boot-state-c18f4e81a3b77e93.zst" }),
    "../spikes/tex/image/boot-state-c18f4e81a3b77e93.zst");
  eq("a record with no name is the fixed one", stateUrl({}), IMAGE.state);
  eq("so is an older record's", stateUrl({ file: "boot-state.zst" }), IMAGE.state.replace(/[^/]+$/, "boot-state.zst"));
  check("a name that is a path or another file is not followed",
    ["../x/boot-state-a.zst", "boot-state-a.zst/../../x", "image.json", "https://x/boot-state-a.zst", "boot-state a.zst"]
      .every((file) => stateUrl({ file }) === IMAGE.state));
}

console.log("\na font package's other files, from the owner map");
{
  // BusyTeX takes a font package whole from the machine (app/tex.js
  // machineTree()): its .fd, metrics, fonts and map are named by no source.
  const map = parseOwnerMap([
    "lato.sty lato", "T1LatoLight-TLF.fd lato", "LatoLight-tlf-t1.tfm lato", "Lato-Light.pfb lato", "lato.map lato",
    "algorithm.sty texmf-dist-mathscience", "algorithmic.sty texmf-dist-mathscience",
    "shared.enc lato other", "other.sty other"
  ].join("\n"));
  const font = (pkg) => pkg === "lato";
  eq("a file of a font package brings the whole package",
     fontPackageFiles(map, font, ["lato.sty"]),
     ["Lato-Light.pfb", "LatoLight-tlf-t1.tfm", "T1LatoLight-TLF.fd", "lato.map", "lato.sty", "shared.enc"]);
  eq("a file of any other package brings nothing more", fontPackageFiles(map, font, ["algorithm.sty"]), []);
  eq("nor does a file the map does not know", fontPackageFiles(map, font, ["unknown.sty"]), []);
  check("a file two packages share is the font package's too, not the other's whole",
        !fontPackageFiles(map, font, ["shared.enc"]).includes("other.sty"));
  eq("no map, nothing", fontPackageFiles(null, font, ["lato.sty"]), []);
}

{
  // The index also names packages the image installed (`image: true`): the
  // tab unpacks them in a session without the machine, where algorithm.sty
  // was out of reach; the machine must never install them again, since
  // tlmgr's database does not know Alpine put them there.
  const repo = new Map([
    ["lato", { file: "lato.tar.xz", tl: true }],
    ["algorithms", { file: "algorithms.tar.xz", tl: true, image: true }],
    ["fontconfig", { file: "fontconfig.apk" }]
  ]);
  const { installable, unpackable } = installSets(repo);
  eq("the machine installs the mirror's packages and its APKs, not the image's", [...installable], ["lato", "fontconfig"]);
  eq("the tab unpacks every TeX Live container, the image's included", [...unpackable], ["lato", "algorithms"]);
  const map = new Map([["algorithm.sty", ["algorithms"]], ["lato.sty", ["lato"]]]);
  eq("so a machine compile plans nothing for algorithm.sty",
     planInstall({ map, imports: ["algorithm", "lato"], installable }).packages, ["lato"]);
  eq("and the tab finds its container",
     planInstall({ map, missingFiles: ["algorithm.sty"], installable: unpackable }).packages, ["algorithms"]);
  const none = installSets(null);
  check("no index, nothing either way", none.installable.size === 0 && none.unpackable.size === 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log("failing: " + failures.join(", "));
  process.exit(1);
}
