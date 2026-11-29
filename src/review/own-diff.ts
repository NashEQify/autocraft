// The PR's own change as the lines it adds and removes, without the context lines and line numbers that a merge of the base branch moves.
import { createHash } from "node:crypto";

/** Per file: the header lines that say more than the text (mode, rename, binary) and each hunk's added and removed lines. */
type Parsed = Map<string, string[]>;

const META = /^(new file mode|deleted file mode|old mode|new mode|rename from|rename to|Binary files|GIT binary patch)/;

function parse(diff: string): Parsed {
  const out: Parsed = new Map();
  let hunks: string[] | null = null, cur: string[] | null = null;
  const flush = () => { if (cur?.length && hunks) hunks.push(cur.join("\n")); cur = null; };
  for (const line of diff.split("\n")) {
    const m = /^diff --git a\/.+? b\/(.+)$/.exec(line);
    if (m) { flush(); hunks = []; out.set(m[1]!, hunks); continue; }
    if (!hunks) continue;
    if (line.startsWith("@@")) { flush(); cur = []; continue; }
    if (!cur) { if (META.test(line)) hunks.push(`# ${line}`); continue; }
    if ((line.startsWith("+") || line.startsWith("-")) && !line.startsWith("\\")) cur.push(line);
  }
  flush();
  return out;
}

/** A file's header lines, sorted, and its added and removed lines in order, whatever hunks the diff split them into. */
const fileOf = (hunks: string[]): { meta: string; lines: string[] } => ({
  meta: hunks.filter((x) => x.startsWith("# ")).sort().join("\n"),
  lines: hunks.filter((x) => !x.startsWith("# ")).flatMap((x) => x.split("\n")),
});

/**
 * A hash of what the diff adds and removes, equal for two diffs whose changes are the same lines in the same order whatever the surrounding
 * context: a merge of the base that changes lines near the PR's moves line numbers and splits or joins hunks.
 */
export function ownDiffKey(diff: string): string {
  const h = createHash("sha256");
  for (const [path, hunks] of [...parse(diff)].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const f = fileOf(hunks);
    h.update(`${path}\0${f.meta}\0${f.lines.join("\n")}\0\0`);
  }
  return h.digest("hex");
}

/**
 * The PR's own diff is the same after a clean git merge of the base: the same files, and in each the same header lines and the same added and
 * removed lines, counted without their order. A clean merge writes none of the PR's lines, so a different order can only be the diff
 * aligning the PR's lines differently against the base's new context (a repeated line, a generated file); git's merge of the PR's change
 * and the base's is CI's to check. A binary file, whose content the lines do not show, is never the same.
 */
export function sameAfterCleanMerge(before: string, after: string): boolean {
  if (hasBinary(before) || hasBinary(after)) return false;
  const was = parse(before), now = parse(after);
  if (was.size !== now.size) return false;
  const counted = (lines: string[]): string => [...lines].sort().join("\n");
  for (const [path, hunks] of was) {
    const other = now.get(path);
    if (!other) return false;
    const a = fileOf(hunks), b = fileOf(other);
    if (a.meta !== b.meta || counted(a.lines) !== counted(b.lines)) return false;
  }
  return true;
}

/** True when the diff touches a binary file, whose content the added and removed lines do not show. */
export const hasBinary = (diff: string): boolean => /^(Binary files |GIT binary patch)/m.test(diff);

/** Two diffs of one PR make the same change: the same added and removed lines, and no binary file whose content they cannot show. */
export const sameOwnDiff = (before: string, after: string): boolean => !hasBinary(before) && !hasBinary(after) && ownDiffKey(before) === ownDiffKey(after);

/**
 * What the PR's diff changed from `before` to `after`, as diff text: the hunks of `after` that are not in `before` (with their file headers, which also
 * shows a mode or rename change), then a section of the PR's earlier hunks that `after` no longer has. Empty when nothing changed.
 */
export function changedHunks(before: string, after: string, touched: readonly string[] = []): string {
  const all = new Set(touched);
  const was = parse(before), now = parse(after);
  // One block per path, so a path's header appears once and its dropped hunks sit inside its own block.
  const blocks = new Map<string, string[]>();
  let file: string | null = null, header: string[] = [], hunk: string[] = [];
  const body = (h: string[]) => h.filter((l) => l.startsWith("+") || l.startsWith("-")).join("\n");
  const block = (path: string, head: string[]) => { let b = blocks.get(path); if (!b) blocks.set(path, (b = [...head])); return b; };
  const endHunk = () => {
    if (file && hunk.length && (all.has(file) || !(was.get(file) ?? []).includes(body(hunk)))) block(file, header).push(...hunk);
    hunk = [];
  };
  const endFile = () => {
    endHunk();
    if (!file) return;
    const metaOf = (m: string[]) => m.filter((h) => h.startsWith("# ")).sort().join("\n");
    if (all.has(file) || metaOf(was.get(file) ?? []) !== metaOf(now.get(file) ?? [])) block(file, header);
  };
  for (const line of after.split("\n")) {
    const m = /^diff --git a\/.+? b\/(.+)$/.exec(line);
    if (m) { endFile(); file = m[1]!; header = [line]; continue; }
    if (!file) continue;
    if (line.startsWith("@@")) { endHunk(); hunk = [line]; continue; }
    if (hunk.length) hunk.push(line);
    else header.push(line);
  }
  endFile();
  // The PR's earlier hunks that `after` no longer has; every line is marked so none reads as an addition.
  for (const [path, hunks] of was) {
    const kept = new Set(now.get(path) ?? []);
    const lost = hunks.filter((h) => !h.startsWith("# ") && !kept.has(h));
    if (lost.length) block(path, [`diff --git a/${path} b/${path}`]).push(...lost.flatMap((h) => ["@@ PR change no longer in the diff @@", ...h.split("\n").map((l) => `(gone) ${l}`)]));
  }
  const out = [...blocks.values()].flat();
  return out.length ? `${out.join("\n")}\n` : "";
}

/** How many of the added and removed lines of two diffs of the same PR are in one of them only. */
export function changedLines(before: string, after: string): number {
  const was = parse(before), now = parse(after);
  let n = 0;
  for (const path of new Set([...was.keys(), ...now.keys()])) {
    const left = new Map<string, number>();
    const count = (hunks: string[] | undefined, by: 1 | -1): void => {
      for (const l of (hunks ?? []).filter((h) => !h.startsWith("# ")).flatMap((h) => h.split("\n"))) left.set(l, (left.get(l) ?? 0) + by);
    };
    count(was.get(path), 1);
    count(now.get(path), -1);
    for (const d of left.values()) n += Math.abs(d);
  }
  return n;
}

/**
 * How many of the lines another PR's own diff (`other`) adds or removes a combination undid, where `combined` is the diff the combination
 * makes onto a tree that holds `other`, and `own` is the combined PR's own diff: lines `other` added that `combined` removes beyond what
 * `own` removes, and lines `other` removed that `combined` adds back beyond what `own` adds. Lines are counted as a multiset per file.
 */
export function otherLinesChanged(own: string, combined: string, other: string): number {
  const mine = parse(own), all = parse(combined), theirs = parse(other);
  const lines = (p: Parsed, path: string, sign: "+" | "-"): Map<string, number> => {
    const m = new Map<string, number>();
    for (const l of (p.get(path) ?? []).filter((h) => !h.startsWith("# ")).flatMap((h) => h.split("\n"))) if (l.startsWith(sign)) m.set(l.slice(1), (m.get(l.slice(1)) ?? 0) + 1);
    return m;
  };
  let n = 0;
  for (const path of theirs.keys()) {
    if (!all.has(path)) continue;
    for (const [sign, undo] of [["-", "+"], ["+", "-"]] as const) {
      // Lines the combination removes (adds) beyond the combined PR's own diff, met against the lines the other PR added (removed).
      const extra = lines(all, path, sign), ownSide = lines(mine, path, sign), theirSide = lines(theirs, path, undo);
      for (const [l, k] of extra) n += Math.min(Math.max(0, k - (ownSide.get(l) ?? 0)), theirSide.get(l) ?? 0);
    }
  }
  return n;
}

/**
 * What a review owes a head made by our merge of the base branch. The reviewer reads the PR's own diff, which the merge leaves as it was
 * unless the conflict resolution changed it: unchanged, the earlier verdict carries; changed, only those hunks are read; unknown, the whole diff.
 */
export function reviewAfterBaseMerge(ownDiff: string | null): "carry" | "delta" | "full" {
  return ownDiff === "same" ? "carry" : ownDiff === "changed" ? "delta" : "full";
}
