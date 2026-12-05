// Which of AutoCraft's own open issues have work that landed on the default branch: deterministic, no model. Two sources:
// pull requests the mirror shows merged into the default branch after the issue was opened that name the issue (a closing link,
// a closing keyword or a #mention), and, on the daily sweep, commits the issue's timeline shows referring to it that the
// default branch contains. Open pull requests, pull requests closed unmerged or merged into another branch, and commits off
// the default branch are never references.
import { textRefs } from "../core/open-prs.ts";
import type { MergedPr } from "../data/groom/index.ts";
import type { Querier } from "../mirror.ts";
import { ownerOf, slugOf } from "../owners.ts";

/** A reference of an issue: `pr:<n>` (a merged pull request) or `commit:<sha>`. `at`: when it landed, when known. */
export type Reference = { key: string; at: string | null; pr?: number; sha?: string };

export const prKey = (n: number): string => `pr:${n}`;
export const commitKey = (sha: string): string => `commit:${sha}`;

const numbers = (v: unknown): number[] => (Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : []);
const parsed = (s: string | null): unknown => { try { return s === null ? null : JSON.parse(s); } catch { return null; } };

/** The issue numbers a merged pull request names: its closing links, and every #n of its title and body (closing keywords included). */
export function namedIssues(pr: MergedPr): Set<number> {
  const out = new Set(numbers(parsed(pr.closingIssues)));
  let refs = parsed(pr.textRefs);
  if (!Array.isArray(refs)) refs = parsed(textRefs(pr.title, pr.body));
  if (Array.isArray(refs)) for (const n of [...numbers(refs[0]), ...numbers(refs[1])]) out.add(n);
  return out;
}

/**
 * The merged pull requests that name each issue of `issues`, by issue number: only those merged after the issue was opened
 * (`prs` holds only merges into the default branch). An issue without any is left out.
 */
export function mergedReferences(issues: readonly { number: number; createdAt: string | null }[], prs: readonly MergedPr[]): Map<number, Reference[]> {
  const opened = new Map(issues.map((i) => [i.number, i.createdAt ?? ""]));
  const out = new Map<number, Reference[]>();
  for (const pr of prs) {
    for (const n of namedIssues(pr)) {
      const at = opened.get(n);
      if (at === undefined || n === pr.number || pr.mergedAt <= at) continue;
      (out.get(n) ?? out.set(n, []).get(n)!).push({ key: prKey(pr.number), at: pr.mergedAt, pr: pr.number });
    }
  }
  return out;
}

/** Issues one timeline query reads. */
export const TIMELINE_BATCH = 25;

/** The commit references in the timelines of `issues`: one aliased field per issue. */
export const timelineQuery = (issues: readonly number[]) => `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {${issues.map((n) => `
    i${n}: issue(number: ${n}) { timelineItems(first: 100, itemTypes: [REFERENCED_EVENT]) { nodes { ... on ReferencedEvent { createdAt isCrossRepository commit { oid messageHeadline associatedPullRequests(first: 5) { nodes { number } } } } } } }`).join("")}
  }
}`;

/** A commit an issue's timeline shows referring to it, with the pull requests GitHub associates with the commit. */
export type TimelineCommit = { sha: string; at: string; title: string; prs: number[] };

type TimelineData = { repository?: Record<string, { timelineItems?: { nodes?: ({ createdAt?: string; isCrossRepository?: boolean; commit?: { oid?: string; messageHeadline?: string; associatedPullRequests?: { nodes?: ({ number?: number } | null)[] } } | null } | null)[] } } | null> };

/** The same-repository commits of each issue's timeline, first reference of each commit only. */
export function parseTimeline(data: unknown, issues: readonly number[]): Map<number, TimelineCommit[]> {
  const repo = (data as TimelineData | null)?.repository ?? {};
  const out = new Map<number, TimelineCommit[]>();
  for (const n of issues) {
    const seen = new Set<string>();
    const list: TimelineCommit[] = [];
    for (const e of repo[`i${n}`]?.timelineItems?.nodes ?? []) {
      const sha = e?.commit?.oid;
      if (!e || e.isCrossRepository || !sha || !/^[0-9a-f]{40}$/.test(sha) || seen.has(sha)) continue;
      seen.add(sha);
      list.push({ sha, at: e.createdAt ?? "", title: e.commit?.messageHeadline ?? "", prs: (e.commit?.associatedPullRequests?.nodes ?? []).flatMap((p) => (Number.isInteger(p?.number) ? [p!.number!] : [])) });
    }
    if (list.length) out.set(n, list);
  }
  return out;
}

/** Reads the commit references of `issues` in batches of TIMELINE_BATCH. */
export async function readTimelines(q: Querier, repo: string, issues: readonly number[]): Promise<Map<number, TimelineCommit[]>> {
  const out = new Map<number, TimelineCommit[]>();
  for (let i = 0; i < issues.length; i += TIMELINE_BATCH) {
    const part = issues.slice(i, i + TIMELINE_BATCH);
    for (const [n, list] of parseTimeline(await q.query(timelineQuery(part), { owner: ownerOf(repo), name: repo }), part)) out.set(n, list);
  }
  return out;
}

/** A read of GitHub through gh (src/task/review/diff.ts gh): exit code and output. */
export type GhRead = (args: string[]) => Promise<{ code: number | null; out: string; err: string }>;

/**
 * Whether the default branch `branch` contains `sha`: GitHub's compare of the branch with the commit is `behind` (the commit is
 * an ancestor of the branch) or `identical`. A failed read throws, so the commit is looked at again on the next sweep.
 */
export async function onDefaultBranch(gh: GhRead, repo: string, branch: string, sha: string): Promise<boolean> {
  const r = await gh(["api", `repos/${slugOf(repo)}/compare/${encodeURIComponent(branch)}...${sha}`, "--jq", ".status"]);
  if (r.code !== 0) throw new Error(`compare ${branch}...${sha.slice(0, 7)}: ${r.err.trim().slice(0, 200) || `exit code ${r.code}`}`);
  const status = r.out.trim();
  return status === "behind" || status === "identical";
}
