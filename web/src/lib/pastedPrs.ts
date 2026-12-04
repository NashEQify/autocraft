// The PRs a pasted text names, for the box in the Merge train page's Add overlay (src/modules/maintain/core/AddPr.tsx). No framework
// imports: the tests load this file directly.
import { t } from "../../../src/i18n/index.ts";

const short = (repo: string) => repo.slice(repo.lastIndexOf("/") + 1);
export type Pr = { repo: string; number: number };

/**
 * The PRs a pasted text names, each once: GitHub pull request links and `repo#12`, split on spaces, commas and lines; `#12` or `12`
 * only when the sender runs one repo. `skipped` holds what it could not read, or a repo the sender does not run.
 */
export function readPrs(text: string, repos: readonly string[]): { prs: Pr[]; skipped: string[] } {
  const prs: Pr[] = [];
  const skipped: string[] = [];
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    const url = /github\.com\/[^/\s]+\/([^/\s]+)\/pull\/(\d+)/i.exec(token);
    const ref = url ? [url[1]!, url[2]!] : /^(?:([\w.-]+)#|#)?(\d+)$/.exec(token)?.slice(1);
    if (!ref) { skipped.push(token); continue; }
    const [name, n] = ref;
    const repo = name ? repos.find((r) => short(r).toLowerCase() === name.toLowerCase()) : repos.length === 1 ? repos[0] : undefined;
    if (!repo) { skipped.push(name ? t("{ref} (you cannot merge in {repo})", { ref: token, repo: name }) : t("{ref} (name the repo: repo#12)", { ref: token })); continue; }
    if (!prs.some((p) => p.repo === repo && p.number === Number(n))) prs.push({ repo, number: Number(n) });
  }
  return { prs, skipped };
}
