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
// which is also what the page tells a user when the manifest 404s. The
// repository index and the archives it names -- the packages a built image
// does not carry -- are served the same way, out of spikes/tex/repo and
// spikes/tex/extras.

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
  base: "alpine-3.20.10-minirootfs",
  /** Served from the spike's prepared artifacts, which prepare.mjs refreshes. */
  manifestUrl: "../spikes/tex/manifest.json",
  packagesUrl: "../spikes/tex/packages/",
  /** What refresh-repo.mjs regenerates: the repository index, and the archives it names. */
  repoIndexUrl: "../spikes/tex/repo/",
  repoPackagesUrl: "../spikes/tex/extras/"
};

/** The rootfs the machine starts from, and the name it takes in the 9p share. */
export const ROOTFS_URL = "../vendor/alpine/alpine-minirootfs-3.20.10-x86.tar.gz";
export const ROOTFS_NAME = "alpine-minirootfs-3.20.10-x86.tar.gz";

/**
 * Which TeX a job needs is decided by the spike's coverage pass, not by hand:
 * the packages that made the paper's .fls resolve, minus the ones pdflatex
 * generates at install time. The list lives with the spike because that is
 * where it was measured and where prepare.mjs regenerates the files.
 */
export const TEX_PACKAGES_MANIFEST = "../spikes/tex/manifest.json";

/**
 * The prebuilt TeX disk image.
 *
 * Built by spikes/tex/build-image.mjs, which boots the same emulator headless,
 * puts Alpine and the prepared TeX package set on a disk exactly as the page
 * does, and bakes the rest of the distribution into the apk repository on it,
 * so a fresh machine compiles without an install. 2560 MiB, larger than
 * PROFILE.diskMb, because an image-backed machine reaches its disk through
 * v86's streamed buffer rather than one ArrayBuffer, and the ~2 GiB buffer
 * ceiling that bounds PROFILE.diskMb does not apply to it.
 */
export const IMAGE = {
  url: "../spikes/tex/image/tex-disk.img",
  /** What the disk is, written by the build beside it: digest, build time, files. */
  meta: "../spikes/tex/image/image.json"
};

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
 * Job names are TeX's, not ours: alphanumerics, dashes and underscores only.
 * The compile chain interpolates one into a shell command line, so anything
 * else is refused here rather than escaped there.
 */
export function checkJob(job) {
  if (!/^[A-Za-z0-9_-]+$/.test(job)) {
    throw new Error(
      `${JSON.stringify(job)} is not a job name. TeX takes letters, digits, ` +
      `dashes and underscores; anything else would also be read by the shell ` +
      `the compile runs under.`
    );
  }
  return job;
}
