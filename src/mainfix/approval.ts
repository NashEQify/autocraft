// Per-repo approval for the pipeline to act on a red default branch: rerun the failed jobs, push a fix PR, and open an issue for an
// infrastructure failure. Its own approval, given by an operator, or a maintainer with write access to the repo, from the dashboard
// (src/dash/api/admin.ts). A person gives it, so it acts whether or not the repo's automatic work is on.
import { loadMainFixApprovals } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";

export { setMainFixApproval } from "../data/control/index.ts";

/** Those of `repos` where Fix red main may act now: the repo has the approval. */
export async function mainFixRepos(db: Db, repos: readonly string[]): Promise<Set<string>> {
  const approved = await loadMainFixApprovals(db, repos);
  return new Set(repos.filter((r) => approved.has(r)));
}
