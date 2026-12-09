// What a LaTeX machine is, as opposed to the blank ones the main page builds.
//
// The spike measured every number here rather than assuming it. TeX Live with
// the paper's coverage -- and the four engines the compiler menu offers --
// installs to about 1 GB, so the disk is 1.75 GiB: room for the distribution,
// the project, and the scratch files a multi-pass build leaves behind, with
// about 800 MB to spare.
//
// Not 2 GiB, because a browser will not hand back that much as one
// ArrayBuffer. Measured on Chrome 155: 2046 MiB allocates, 2047 MiB does not
// ("Array buffer allocation failed"), which is the ceiling crbug.com/40055619
// calls 2.15 GB. The disk is one ArrayBuffer, so 1792 MiB keeps a quarter of
// a gigabyte of margin for other machines and future versions. Node -- where
// the spike ran -- has no such ceiling, which is how 2048 survived measurement
// and only the page discovered it.
//
// Memory is 1 GiB, which is what a warm pdflatex pass ran in; the 128 MB the
// main page boots with is not enough to hold the format, let alone typeset
// into it. Chunk size stays at the engine's default: the disk is ordinary
// ext2 and the chunker never sees a reason to differ.
//
// The TeX distribution is served from the same static origin as everything
// else, out of the spike's prepared cache. That cache is gitignored -- it is
// 350 MB of downloads -- and regenerateable with `node spikes/tex/prepare.mjs`,
// which is also what the page tells a user when the manifest 404s. Missing
// packages come from the TeX Live 2026 mirror: `node spikes/tex/tlnet.mjs`
// writes spikes/tex/tlnet/ (index, local tlpdb, owner map, and ~1 GB of
// containers), and the image builder bakes all of it. A machine built before
// the mirror keeps its own APK index on disk; no older APK index is served.

/** Geometry and memory for a machine that will hold a TeX distribution. */
export const PROFILE = {
  name: "latex",
  /** 1 GB of TeX Live plus project plus build scratch; margin under the browser's ceiling (see above). */
  diskMb: 1792,
  /** The engine's default chunk size. */
  chunkSize: 256 * 1024,
  /** What a warm pdflatex pass needs; the default 128 MB will not hold it. */
  ramMb: 1024,
  /** Identity recorded in the manifest, like any other base. */
  base: "alpine-3.24.0-minirootfs",
  /** Served from the spike's prepared artifacts, which prepare.mjs refreshes. */
  manifestUrl: "../spikes/tex/manifest.json",
  packagesUrl: "../spikes/tex/packages/",
  /** The TeX Live index tlnet.mjs writes; its containers are beside it. */
  tlnetIndexUrl: "../spikes/tex/tlnet/",
  tlnetPackagesUrl: "../spikes/tex/tlnet/archive/"
};

/** The rootfs the machine starts from, and the name it takes in the 9p share. */
export const ROOTFS_URL = "../vendor/alpine/alpine-minirootfs-3.24.0-x86.tar.gz";
export const ROOTFS_NAME = "alpine-minirootfs-3.24.0-x86.tar.gz";


/**
 * The prebuilt TeX disk image.
 *
 * Built by spikes/tex/build-image.mjs, which boots the same emulator headless,
 * puts Alpine and the prepared TeX package set on a disk exactly as the page
 * does, and bakes the rest of the distribution into the TeX Live repository on
 * it, so a fresh machine compiles without an install. 2560 MiB, larger than
 * PROFILE.diskMb, because an image-backed machine reaches its disk through
 * v86's streamed buffer rather than one ArrayBuffer, and the ~2 GiB buffer
 * ceiling that bounds PROFILE.diskMb does not apply to it.
 */
export const IMAGE = {
  url: "../spikes/tex/image/tex-disk.img",
  /** What the disk is, written by the build beside it: digest, build time, files. */
  meta: "../spikes/tex/image/image.json",
  /**
   * The install index the build baked onto the disk, also written beside it.
   * image.json's `index` records their digests, so a page can take these
   * instead of copying the disk's own through the share.
   */
  ownerMap: "../spikes/tex/image/owner.map",
  repo: "../spikes/tex/image/repo.json",
  /**
   * The same disk as zstd parts (spikes/tex/pack-image.mjs), named the way
   * v86's use_parts reads them: `tex-disk-<start>-<end>.zst` beside this.
   * Booted from only when image.json's `parts` names this build's digest.
   */
  parts: "../spikes/tex/image/parts/tex-disk.zst",
  /**
   * A machine saved at its shell prompt (spikes/tex/boot-state.mjs), which the
   * page restores in place of booting the kernel when bootState() says the
   * record is this page's to restore.
   */
  state: "../spikes/tex/image/boot-state.zst",
  /** The v86 build the page runs, to compare with the state's record. */
  v86Version: "../vendor/v86/VERSION"
};

/**
 * Whether the saved machine in image.json's `state` can be restored here.
 *
 * The state is the whole machine, so what it must match is the emulator
 * restoring it, not the files on disk: the same v86 build (its dump format is
 * versioned, and a mismatch fails inside v86's init where the page cannot
 * recover), the same memory, the same disk geometry -- and only for a disk
 * that is the served image, since a blank disk has another size and its own
 * boot. The file must be served at the size recorded, because v86 would
 * retry a missing one forever.
 *
 * @param {Object|null} record image.json's `state`
 * @param {{version: string|null, ramMb: number, diskBytes: number, onImage: boolean, servedBytes: number|null}} here
 * @returns {boolean}
 */
/**
 * Where the saved machine a record names is fetched from: the file the record
 * names, beside image.json, when it is a plain name of the state's form, else
 * the fixed name. The asset host serves the state as immutable for a year, so
 * a new state under the old name stayed unseen by every browser that had the
 * old; named by its content, each state is a new address.
 *
 * @param {{file?: string}|null} record image.json's `state`
 * @returns {string} relative to the page, as IMAGE.state
 */
export function stateUrl(record) {
  const file = record && typeof record.file === "string" ? record.file : "";
  if (!/^boot-state[A-Za-z0-9_-]*\.zst$/.test(file)) return IMAGE.state;
  return IMAGE.state.slice(0, IMAGE.state.lastIndexOf("/") + 1) + file;
}

export function bootState(record, { version, ramMb, diskBytes, onImage, servedBytes }) {
  if (!record || typeof record !== "object" || !onImage) return false;
  if (!version || record.v86 !== version) return false;
  if (record.memoryMb !== ramMb || record.diskBytes !== diskBytes) return false;
  return Number.isInteger(record.bytes) && record.bytes > 0 && servedBytes === record.bytes;
}

/**
 * Where a machine's disk comes from: its own manifest if the branch exists,
 * the prebuilt image if one is served, zeros otherwise.
 *
 * A branch's base is decided once, when it is created, and the manifest is the
 * authority from then on: a branch built on zeros must keep booting from zeros
 * even after an image appears, or its chunks would hydrate onto a disk that
 * already has content. The image is consulted only for a branch that does not
 * exist yet.
 *
 * The URL is not enough to identify the image, because rebuilding it changes
 * the bytes without changing the path. baseId carries the content identity --
 * of the branch's own recorded base, or of the served meta when a new branch
 * takes the image -- and the caller compares the two before hydrating.
 *
 * @param {Object} options
 * @param {{diskSize: number, base: string, baseIsBlank: boolean, baseId?: string}} [options.existing] the branch's manifest, if it exists
 * @param {number|null} [options.imageBytes] the image's length in bytes, if one is served
 * @param {string|null} [options.imageId] the served image's content identity, if it can be read
 * @returns {{diskSize: number, base: string, baseIsBlank: boolean, baseId: string|null}}
 */
export function baseGeometry({ existing = null, imageBytes = null, imageId = null, profile = PROFILE } = {}) {
  if (existing) {
    return {
      diskSize: existing.diskSize, base: existing.base,
      baseIsBlank: !!existing.baseIsBlank, baseId: existing.baseId ?? null
    };
  }
  if (imageBytes) {
    return { diskSize: imageBytes, base: IMAGE.url, baseIsBlank: false, baseId: imageId };
  }
  return {
    diskSize: profile.diskMb * 1024 * 1024, base: profile.base,
    baseIsBlank: true, baseId: null
  };
}

/**
 * The compilers a project can name, with the same names Overleaf offers.
 *
 * Overleaf's project settings carry a compiler name -- the four in its
 * "Choosing a LaTeX Compiler" help page: pdfLaTeX, LaTeX, XeLaTeX, LuaLaTeX --
 * and its CLSI turns the name into a latexmk flag: `-pdf`, `-pdfdvi`,
 * `-xelatex`, `-lualatex` (services/clsi/app/js/LatexRunner.js, COMPILER_FLAGS).
 * The name is validated against a settings allowlist before the compile starts
 * (safeCompilers in services/web/config/settings.defaults.js, checked in
 * ClsiManager.mjs), and anything unknown falls back to pdflatex.
 *
 * This registry is the same surface for this machine: the name is the setting,
 * and the command is what the name means here. Two of the four engines differ
 * in their artifact, not just their binary -- pdflatex, xelatex and lualatex
 * write ${job}.pdf, latex writes ${job}.dvi. Overleaf's LaTeX option still
 * ends in a PDF because latexmk's -pdfdvi rule hands the DVI to dvipdfm; the
 * chain below does the same when the machine carries dvipdfmx.
 */
export const COMPILERS = {
  pdflatex: { command: "pdflatex -interaction=nonstopmode -synctex=1", writes: "pdf" },
  latex: {
    command: "latex -interaction=nonstopmode -synctex=1",
    writes: "dvi",
    /** The -pdfdvi half of Overleaf's LaTeX option, spelled as this image does. */
    pdfFrom: "dvipdfmx -q -E"
  },
  xelatex: { command: "xelatex -interaction=nonstopmode -synctex=1", writes: "pdf" },
  lualatex: { command: "lualatex -interaction=nonstopmode -synctex=1", writes: "pdf" }
};

/** What a project compiles with unless its settings say otherwise, as on Overleaf. */
export const DEFAULT_COMPILER = "pdflatex";

/**
 * The spec a compiler name names, or a refusal.
 *
 * The name picks a command line, so it is looked up rather than interpolated,
 * the same way Overleaf's safeCompilers is checked with indexOf. An unknown
 * name is refused here, before any shell sees it.
 */
export function compilerSpec(name) {
  const spec = COMPILERS[name];
  if (!spec) {
    throw new Error(
      `${JSON.stringify(name)} is not a compiler this machine knows. ` +
      `The choices are ${Object.keys(COMPILERS).join(", ")}, the four Overleaf offers.`
    );
  }
  return spec;
}

export const BIBTEX = "bibtex";

/**
 * Job names are the user's to pick, with the few refusals nothing can carry.
 *
 * The chain builds a shell command per pass, per bibtex, per conversion, and
 * interpolates the name into each; every one of those points passes the name
 * through `quote` in files.js, so the shell story is quoting, not an alphabet.
 * What remains refused is what no quoting fixes: a control character cannot
 * ride the one console line a command travels on, a path separator would move
 * the artifacts into a directory, a leading dash is an option to every engine,
 * and a trailing .tex would double the extension the command adds. The old
 * alphabet predates the quoting, and a measured guest run settled the rest:
 * pdflatex, xelatex and bibtex all compiled "Resume v0.2.tex" from the shell
 * with the name in single quotes, artifacts and all.
 */
export function checkJob(job) {
  const refuse = (why) => {
    throw new Error(`${JSON.stringify(job)} is not a job name: ${why}.`);
  };
  if (!job || typeof job !== "string") refuse("a job name is required");
  if (/[\u0000-\u001f\u007f]/.test(job)) {
    refuse("a control character cannot ride the console line a command travels on");
  }
  if (job.includes("/") || job.includes("\\")) refuse("a path separator is not part of a job name");
  if (job.startsWith("-")) refuse("a leading dash would be read as an engine option");
  if (/\.tex$/i.test(job)) refuse("the .tex extension is added by the command, not part of the name");
  return job;
}
