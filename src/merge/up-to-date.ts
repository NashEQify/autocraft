// Whether a repo's default branch requires branches to be up to date before merging: its rules (a required-checks rule with the strict
// policy) or its classic protection (strict required status checks). Read through gh; the merge step keeps one reading per repo for a while.
import { slugOf } from "../owners.ts";
import { exec as defaultExec, type Exec } from "../fixup/git.ts";

/**
 * What the default branch says about up-to-date branches: its rules (true: a required-checks rule asks for up-to-date branches), its
 * classic protection's required checks (strict, loose, missing: GitHub answered 404) and, when `branchToo`, whether the branch is
 * protected at all. Null: not read.
 */
export type UpToDateReading = { rules: boolean | null; protection: "strict" | "loose" | "missing" | null; protectedBranch: boolean | null };

export async function readUpToDate(exec: Exec, repo: string, branch: string, branchToo: boolean): Promise<UpToDateReading> {
  let rules: boolean | null = null, protection: "strict" | "loose" | "missing" | null = null, protectedBranch: boolean | null = null;
  const r = await exec("gh", ["api", `repos/${slugOf(repo)}/rules/branches/${branch}`]);
  if (r.code === 0) {
    try {
      const list = JSON.parse(r.stdout) as { type?: string; parameters?: { strict_required_status_checks_policy?: boolean } }[];
      if (Array.isArray(list)) rules = list.some((x) => x.type === "required_status_checks" && x.parameters?.strict_required_status_checks_policy === true);
    } catch { /* not read */ }
  }
  const p = await exec("gh", ["api", `repos/${slugOf(repo)}/branches/${branch}/protection/required_status_checks`]);
  if (p.code === 0) {
    try {
      const strict = (JSON.parse(p.stdout) as { strict?: unknown }).strict;
      if (typeof strict === "boolean") protection = strict ? "strict" : "loose";
    } catch { /* not read */ }
  } else if (/\bHTTP 404\b|Not Found|not protected|not enabled/i.test(`${p.stderr} ${p.stdout}`)) protection = "missing";
  if (branchToo) {
    const b = await exec("gh", ["api", `repos/${slugOf(repo)}/branches/${branch}`]);
    if (b.code === 0) {
      try {
        const v = (JSON.parse(b.stdout) as { protected?: unknown }).protected;
        if (typeof v === "boolean") protectedBranch = v;
      } catch { /* not read */ }
    }
  }
  return { rules, protection, protectedBranch };
}

/** True: the branch must be up to date; false: neither its rules nor its protection ask for it; null: not read. */
export const upToDateRequired = (r: UpToDateReading): boolean | null =>
  r.rules === true || r.protection === "strict" ? true : r.rules === false && (r.protection === "loose" || r.protection === "missing") ? false : null;

/** How long the merge step trusts one reading of a repo: a branch's protection rarely changes, and a wrong reading costs one refused merge. */
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: boolean | null }>();

/** upToDateRequired() of the repo's default branch, read at most once per CACHE_MS per repo (a reading that failed is not kept). */
export async function requiresUpToDate(repo: string, branch: string, exec: Exec = defaultExec, now = Date.now()): Promise<boolean | null> {
  const key = `${repo}:${branch}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const value = upToDateRequired(await readUpToDate(exec, repo, branch, false));
  if (value !== null) cache.set(key, { at: now, value });
  return value;
}
