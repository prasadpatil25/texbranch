// A project's files before its machine is up: the branch's project/, read
// through the host, for the editor page to show while the boot runs.
//
// Opening a project used to show nothing until the machine had booted --
// hydrated, restored and mounted, 2-3 s to reopen locally, 8-10 s for a new
// project's first boot, about 21 s on the static site, whose disk comes
// from an asset host. Everything the editor shows first is on the branch
// already: the project lane keeps project/ as ordinary files (AGENTS.md,
// "two lanes, one branch"), and a GitHub build leaves its PDF on
// `<branch>-pdf` (src/tex/actions.js). So the page reads those, shows the
// tree, the main document and the last PDF read-only, and the boot goes on
// behind them unchanged; when the machine is up the editor is its as ever.
//
// Nothing here writes. What is shown is the branch's project/ as it stands,
// which the boot's pull (src/tex/project.js pull()) reconciles with the
// disk: a file edited on the disk and not yet committed shows its committed
// text here until the machine is up. That is the read-only part's reason as
// much as the missing guest is.

import { PROJECT_PREFIX, isBuildOutput, isTreePath, sameProjectFiles } from "./project.js";
import { candidates, chooseMain, needsSources, isDocument } from "./maindoc.js";
import { pdfRef } from "./actions.js";

/**
 * Read a branch for showing. Null when the branch does not exist (a new
 * project, which the boot makes) or holds no project files.
 *
 * @param {import("../host/adapter.js").Host} host
 * @param {string} branch
 * @param {Object} [options]
 * @param {string|null} [options.saved] the main document this browser chose for the branch
 */
export async function glance(host, branch, { saved = null } = {}) {
  // The build's ref is asked for beside the branch's, not after the files:
  // read in turn, the PDF was nine requests behind, and on github.com a quick
  // boot was up before it, so the glance never showed it (measured).
  const build = host.resolveRef(pdfRef(branch)).catch(() => null);
  const head = await host.resolveRef(branch);
  if (!head) return null;
  const entries = await host.readTree(head.tree);
  const ids = new Map();
  for (const entry of entries) {
    if (!entry.path.startsWith(PROJECT_PREFIX)) continue;
    const path = entry.path.slice(PROJECT_PREFIX.length);
    if (!path || !isTreePath(path) || isBuildOutput(path)) continue;
    ids.set(path, entry.id);
  }
  if (!ids.size) return null;
  const files = [...ids.keys()].sort();

  const reads = new Map();
  const read = (path) => {
    if (!ids.has(path)) return Promise.reject(new Error(`${path} is not in ${branch}'s project files`));
    if (!reads.has(path)) {
      const pending = host.readObject(ids.get(path));
      // A failed read is not kept: the next click asks again.
      pending.catch(() => reads.delete(path));
      reads.set(path, pending);
    }
    return reads.get(path);
  };

  // The main document as the page would choose it, reading the candidates
  // only when the choice would otherwise be a guess (maindoc.js).
  let documents = null;
  if (needsSources({ files, saved })) {
    documents = new Set();
    const texts = await Promise.all(candidates(files).map(async (file) => {
      try { return [file, new TextDecoder().decode(await read(file))]; } catch { return [file, ""]; }
    }));
    for (const [file, text] of texts) if (isDocument(text)) documents.add(file);
  }
  const main = chooseMain({ files, saved, documents });

  return {
    branch,
    head: head.commit,
    // Whether the branch has a machine yet (the machine lane's manifest).
    machine: entries.some((e) => e.path === "manifest.json"),
    files,
    ids,
    main,
    read,
    /**
     * The last GitHub build's PDF, when it is of this main document: the
     * build's record names the document and the commit it compiled. Null
     * when there is none, or it is another document's. `current`: it
     * compiled the project's files as they are -- the head, or a commit with
     * the same project folder (sameProjectFiles()): by commit alone, any
     * machine sync after the build called its PDF an earlier version's.
     */
    async pdf() {
      const ref = await build;
      if (!ref) return null;
      const outputs = new Map((await host.readTree(ref.tree)).map((e) => [e.path, e.id]));
      if (!outputs.has("build.json")) return null;
      let record;
      try { record = JSON.parse(new TextDecoder().decode(await host.readObject(outputs.get("build.json")))); } catch { return null; }
      if (!main || record.main !== main) return null;
      const job = main.split("/").pop().replace(/\.tex$/i, "");
      const id = outputs.get(`${job}.pdf`);
      if (!id) return null;
      const [pdf, current] = await Promise.all([host.readObject(id), sameProjectFiles(host, record.commit, head).catch(() => false)]);
      return { pdf, record, current };
    }
  };
}
