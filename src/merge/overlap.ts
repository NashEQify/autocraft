// Combining overlapping PRs in an integration batch. A member that merges cleanly on the batch's base but conflicts with the members
// taken before it overlaps them (src/core/decide.ts overlapHolds sends such PRs to one batch). Its conflicts with them are resolved in
// the PR's fix session, as the conflict step resolves a conflict with the default branch (src/fixup/conflict-session.ts): the merge
// tree with its markers seeds the workspace, the session resolves the files (a generated file by running its generator), and the
// answers are spliced into the batch's merge commit of the PR. Nothing is pushed to the PR's branch: the PR keeps its head and its
// merge approval (our own change, owner rule B1), and the batch PR's CI checks the combined tree once for every member. When the
// combination changed lines of the PR's own diff, the patch check reads the resolved sections first.
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isHalt } from "../agents/call.ts";
import type { By } from "../core/gates.ts";
import { fixAllowed } from "../core/decide.ts";
import { loadPrFact } from "../core/facts.ts";
import { conflictShown, checkSections, generatedCheckFile } from "../fixup/conflict.ts";
import { conflictSeed, sessionResolution, splicedShown } from "../fixup/conflict-session.ts";
import type { FixupDeps } from "../fixup/index.ts";
import { answerText, buildScriptsAt } from "../fixup/patch.ts";
import { defaultSessionDeps, type FixSessionDeps } from "../fixup/session.ts";
import { endStepPod } from "../fixsession/park.ts";
import { fixSessionsOn } from "../fixsession/switch.ts";
import { checkLine, parseCheck } from "../patchcheck/index.ts";
import { CHECK_DIFF_CAP, CHECK_PATCH_CAP } from "../patchcheck/types.ts";
import { untrustedJson } from "../prompts/index.ts";
import { changedLines } from "../review/own-diff.ts";
import type { Db } from "../db/index.ts";
import type { BatchGit } from "./batch-git.ts";

export type CombineDeps = {
  /** What fix sessions run on; null when this runner cannot reach a workspace (default: the cluster this runner is in). */
  fixSession?: (db: Db) => FixSessionDeps | null;
  /** The patch check of a combination that changed the PR's own lines (the fixup.check prompt). */
  check: FixupDeps["check"];
};

export type CombineTask = {
  repo: string; number: number; title: string;
  /** The PR head and the batch's tip it is merged onto (the base plus the members taken before it). */
  head: string; onto: string;
  /** How the base reads in the session's task: the default branch and the members it carries. */
  base: string;
  author: { name: string; email: string };
  by: By; root: string; log: (line: string) => void; scrub: (raw: string) => string;
};

export type Combined =
  /** The batch's merge commit of the PR, the files resolved and how many of the PR's own diff lines the combination changed. */
  | { kind: "ok"; commit: string; files: string[]; ownLines: number; checked: boolean }
  /** Not this PR's to combine (nobody approved fixing it, a quiet fix, fix sessions off for conflicts): it waits for a later batch. */
  | { kind: "skip"; reason: string }
  /** Nothing was tried: a workspace, a lease or a model answer to wait for. No try is counted. */
  | { kind: "wait"; reason: string }
  /** A real failure; `count` 2 for one that holds at every try (a file a resolution may not touch, sections over the size limits). */
  | { kind: "failed"; reason: string; count: 1 | 2 };

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 200);

/** Combines PR `t.number` at `t.head` with the batch so far at `t.onto`, which it conflicts with. */
export async function combineOverlap(db: Db, git: BatchGit, t: CombineTask, deps: CombineDeps): Promise<Combined> {
  const ref = `${t.repo}#${t.number}`;
  const f = await loadPrFact(db, t.repo, t.number);
  if (!f || f.head !== t.head) return { kind: "skip", reason: "its head moved" };
  if (!fixAllowed(f)) return { kind: "skip", reason: "nobody approved fixes of it" };
  if (f.quiet) return { kind: "skip", reason: "it is a quiet fix" };
  if (!await fixSessionsOn(db, "conflict", t.repo)) return { kind: "skip", reason: "fix sessions are off for conflicts in this repo" };
  const sessionDeps = (deps.fixSession ?? defaultSessionDeps)(db);
  if (!sessionDeps) return { kind: "wait", reason: "this runner is not in the cluster, so it cannot reach the fix session's workspace" };

  const merge = await git.mergeTreeOf(t.head, t.onto);
  const files = merge.conflicted;
  const scripts = await (async () => { const [h, b] = [await buildScriptsAt(git, t.head), await buildScriptsAt(git, t.onto)]; return h && b ? new Set([...h, ...b]) : null; })();
  if (!scripts) return { kind: "failed", reason: "the build scripts of the PR or the batch could not be read", count: 1 };
  let tree = merge.tree;
  let ownLines = 0, checked = false;
  if (!merge.clean) {
    // The batch's tip carries other members' changes: a file is generated output only when the PR's fork point on the default branch says so.
    const mb = (await git.must(["merge-base", t.head, t.onto])).trim();
    const views = await conflictShown(git, merge.tree, t.head, t.onto, files, scripts, mb);
    if (!views.ok) return { kind: "failed", reason: views.reason, count: views.hold ? 2 : 1 };
    const shown = views.shown;
    const prDiff = await git.diffText(mb, t.head);
    const seed = await conflictSeed(git, merge.tree, t.head, t.onto, t.repo, t.number);
    const byName = t.by === "pipeline" ? "pipeline" : t.by.operator;
    let keepPod = false;
    let answers: Map<string, Map<number, string>>;
    let whole: Map<string, string>;
    try {
      const got = await sessionResolution({ db, deps: sessionDeps, git, log: t.log, by: byName, root: t.root }, t.number, t.repo,
        { ref, title: t.title, quiet: false, base: t.base, reason: "", seed, head: t.head, baseSha: t.onto, prDiff, scripts, shown });
      if (got.kind === "wait") { keepPod = true; return { kind: "wait", reason: got.reason }; }
      // A failure of the session itself (no answer, a lost workspace) is no try at combining: the next batch tries again.
      if (got.kind === "retry") return { kind: "wait", reason: got.reason };
      if (got.kind !== "ok") return { kind: "failed", reason: got.reason, count: 1 };
      answers = got.answers;
      whole = got.whole;
    } catch (e) {
      if (isHalt(e)) keepPod = true;
      throw e;
    } finally {
      // As the conflict step's: the step's hold on the session's pod ends with it, unless it waits or the job halts.
      if (!keepPod) await endStepPod({ ...sessionDeps, db, log: t.log }, { repo: t.repo, number: t.number }, (raw) => t.scrub(oneLine(raw)));
    }
    const resFiles: { path: string; mode: string; content: string }[] = [];
    for (const s of shown) {
      if (s.generated) {
        // As its generator wrote it in the session; the batch's CI checks it.
        const text = whole.get(s.view.path);
        if (text === undefined) return { kind: "failed", reason: `${s.view.path} is generated, and the fix session's change does not rewrite it`, count: 1 };
        resFiles.push({ path: s.view.path, mode: s.mode, content: text });
        continue;
      }
      const got = answers.get(s.view.path);
      if (!got) return { kind: "failed", reason: `the fix session's change has no resolution of ${s.view.path}`, count: 1 };
      const content = splicedShown(s, got);
      if (content === null) return { kind: "failed", reason: `the resolution of ${s.view.path} adds lines that are neither side, or declares code, imports or dependencies`, count: 1 };
      resFiles.push({ path: s.view.path, mode: s.mode, content });
    }
    const scratch = mkdtempSync(join(t.root, ".index-"));
    try {
      tree = await git.withFiles(merge.tree, resFiles, join(scratch, "index"));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const changes = await git.rawChanges(merge.tree, tree);
    if (changes.some((ch) => !files.includes(ch[3]!) || ch[0] !== ch[1])) return { kind: "failed", reason: "the resolution would change files or modes outside the conflicted files", count: 1 };
    const probe = await git.mergeCommit(tree, [t.onto, t.head], `Merge pull request #${t.number}`, t.author);
    ownLines = changedLines(prDiff, await git.diffText(t.onto, probe));
    // A combination that kept the PR's own lines as they are is AutoCraft's own merge: CI on the batch checks it. One that changed them
    // is read by the patch check first, file by file, as the conflict step's resolutions are.
    if (ownLines > 0) {
      for (const s of shown) {
        const sections = s.generated ? [await generatedCheckFile(git, t.head, tree, s)] : checkSections([s.view], (sec) => answerText(answers.get(s.view.path)!.get(sec.id)!));
        if (untrustedJson({ files: sections }).length > CHECK_PATCH_CAP) return { kind: "failed", reason: `the resolved sections of ${s.view.path} are over the ${CHECK_PATCH_CAP} character limit for the check`, count: 2 };
        const reply = await deps.check(db, [{ ref, title: t.title, review_reason: "", fixes: [], diff: prDiff.slice(0, CHECK_DIFF_CAP), patch: "", conflict: { base: t.base, files: sections } }]);
        if (reply === null) return { kind: "wait", reason: `the patch check of ${s.view.path} gave no answer` };
        const verdict = parseCheck(reply);
        if (!verdict.ok) return { kind: "wait", reason: `the patch check of ${s.view.path} gave no valid answer: ${verdict.error}` };
        if (verdict.check.verdict === "reject") return { kind: "failed", reason: `the patch check rejected the combination of ${s.view.path}: ${checkLine(verdict.check)}`, count: 1 };
      }
      checked = true;
    }
    return { kind: "ok", commit: probe, files, ownLines, checked };
  }
  return { kind: "ok", commit: await git.mergeCommit(tree, [t.onto, t.head], `Merge pull request #${t.number}`, t.author), files: [], ownLines, checked };
}
