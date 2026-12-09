// Corpus locations and baseline naming for the eval benches.
//
// Kodak is the committed gate corpus (gitignored, downloaded manually). The
// standard SR sets are optional, gitignored, and report-only until a subset is
// deliberately promoted; see fetch-sets.mjs.
import fs from "node:fs";
import path from "node:path";

export const CORPORA = {
  kodak: { dir: "data/photos", label: "Kodak" },
  set5: { dir: "data/sets/Set5", label: "Set5" },
  set14: { dir: "data/sets/Set14", label: "Set14" },
  bsd100: { dir: "data/sets/BSD100", label: "BSD100" },
  urban100: { dir: "data/sets/Urban100", label: "Urban100" },
};

export function corpusDir(evalDir, name) {
  const c = CORPORA[name];
  if (!c) throw new Error("unknown corpus '" + name + "' (known: " + Object.keys(CORPORA).join(", ") + ")");
  return path.join(evalDir, c.dir);
}

/** Kodak keeps its historical filename; every other corpus gets its own file. */
export function baselinePath(evalDir, name) {
  return path.join(evalDir, name === "kodak" ? "photo-baselines.json" : `photo-baselines.${name}.json`);
}

/** Sorted PNG basenames in a corpus directory. */
export function listCorpus(dir) {
  return fs.readdirSync(dir)
    .filter((f) => /\.png$/i.test(f) && !/^(README|manifest)/i.test(f))
    .sort();
}
