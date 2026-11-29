// What a refused push of a fix-up or conflict merge says, from git's stderr, and which exceptions of the two steps pass. Shared by both
// steps so they record the same cause.
import { GithubError, Transient } from "../mirror.ts";
import { KubeError } from "../build/kube-api.ts";
import { WorkspaceInfraError } from "../build/workspaces.ts";
import { WORKFLOWS_REASON, WORKFLOWS_REFUSAL, type InfraKind } from "../core/rules.ts";

export { WORKFLOWS_REASON, WORKFLOWS_REFUSAL };

export type PushFailure =
  /** The lease saw another push first: the new head gets its own try. */
  | { kind: "superseded"; reason: string }
  /** GitHub refuses the push for good at this head: the branch is protected, or the token may not write to it. */
  | { kind: "denied"; reason: string }
  /** The push would change CI workflow files, which GitHub lets only an identity with the workflows permission write. */
  | { kind: "workflows"; reason: string }
  /** The branch moved on GitHub, or GitHub or the network failed for a moment (`infra`): nothing about the change itself, so it runs again after a fresh read. */
  | { kind: "retry"; reason: string; infra?: InfraKind }
  /** Any other refusal (the fork is gone, the repository is archived, the pack is too large, ...): a failed try with git's own words. */
  | { kind: "failed"; reason: string };


export function pushFailure(stderr: string, denied: string): PushFailure {
  const err = stderr.replace(/\s+/g, " ").trim().slice(0, 200);
  if (/stale info/i.test(err)) return { kind: "superseded", reason: "the branch moved before the push" };
  if (WORKFLOWS_REFUSAL.test(stderr)) return { kind: "workflows", reason: WORKFLOWS_REASON };
  if (/denied|403|permission|not allowed|protected branch|declined|GH013/i.test(err)) return { kind: "denied", reason: denied };
  if (/fetch first|non-fast-forward|\[rejected\]/i.test(err)) return { kind: "retry", reason: "GitHub rejected the push: the branch on GitHub moved since it was read" };
  if (!LASTING_PUSH.test(err) && TRANSIENT_PUSH.test(err)) return { kind: "retry", reason: `the push failed: ${err}`, infra: "service" };
  return { kind: "failed", reason: `the push failed: ${err}` };
}

/** A refusal that stays, whatever else git says with it (a refused pack also hangs up the connection): an HTTP 4xx but 429, a missing or read-only repository, a pack over GitHub's limits. */
const LASTING_PUSH = /\b(?:HTTP|returned error:?) ?4(?!29)\d\d\b|repository not found|not found|read-only|archived|too large|exceeds|larger than/i;
/** git's words for a server or network failure that passes: HTTP 5xx or 429, a timeout, a dropped or refused connection, a rate limit, DNS. */
const TRANSIENT_PUSH = /\b(?:HTTP|error:?|returned error:?) ?(?:5\d\d|429)\b|\b(?:500|502|503|504) (?:Internal|Bad|Service|Gateway)|timed? ?out|timeout|connection (?:reset|refused|closed|timed)|reset by peer|early EOF|unexpected disconnect|the remote end hung up unexpectedly|could not resolve host|temporary failure in name resolution|rate limit|try again later|ECONN(?:RESET|REFUSED)|ETIMEDOUT|EAI_AGAIN/i;

/**
 * A model call that failed before the model spent a token: no Task Runner took it in time, or its lease was lost. The fix-up's model
 * deps throw it instead of returning no reply, so the step reads it as the infrastructure's (infraOf).
 */
export class CallNotTaken extends Error {}

/**
 * The infrastructure layer a failure is proven to come from, by the layer that raised it: `workspace`, the workspace's pod or the exec
 * connection to it (WorkspaceInfraError; a cluster API error that passes: no connection, a 5xx, a timeout, a conflict); `service`,
 * GitHub or the network failing for a moment (HTTP 5xx or 429, a timeout, a reset connection) or a model call nobody took. Null for
 * anything else, a cluster API refusal (403, 404, 422) among them: those are AutoCraft's own faults or permissions, no retry loop.
 */
export function infraOf(e: unknown): InfraKind | null {
  if (e instanceof WorkspaceInfraError) return "workspace";
  if (e instanceof KubeError) return e.status === 0 || e.status === 408 || e.status === 409 || e.status === 429 || e.status >= 500 ? "workspace" : null;
  if (e instanceof Transient || e instanceof CallNotTaken) return "service";
  if (e instanceof GithubError) return e.status === 429 || e.status >= 500 ? "service" : null;
  if ((e as { code?: unknown })?.code === "ECONNRESET") return "service";
  const msg = String((e as Error)?.message ?? e);
  return (!LASTING_PUSH.test(msg) && TRANSIENT_PUSH.test(msg)) || NETWORK_ERROR.test(msg) ? "service" : null;
}
/** A GitHub read (gh's stderr) that failed on GitHub or the network: the infrastructure's; any other (a refusal, a missing PR) is not. */
export const diffInfra = (stderr: string): InfraKind | null => (!LASTING_PUSH.test(stderr) && TRANSIENT_PUSH.test(stderr) ? "service" : null);
/** Node's words for a connection that failed or dropped. */
const NETWORK_ERROR = /socket hang up|fetch failed|ENOTFOUND|EPIPE/;

/**
 * An exception of a fix-up, conflict merge or CI fix that passes: the infrastructure's (infraOf), or a Node network error or a
 * workspace or Task Runner that went away by its words. Any other one (a code error among them) is a failed try with its message.
 */
export function transientError(e: unknown): boolean {
  if (infraOf(e) !== null) return true;
  if (e instanceof KubeError || e instanceof GithubError) return false;
  return TRANSIENT_ERROR.test(String((e as Error)?.message ?? e));
}
/** Words of a workspace pod or Task Runner that went away, and of Node's network errors. */
const TRANSIENT_ERROR = /socket hang up|fetch failed|ENOTFOUND|EPIPE|the workspace did not come back|workspace (?:pod )?(?:was )?(?:lost|gone|evicted|deleted)|pod (?:was )?(?:lost|evicted|deleted)|runner (?:was )?(?:lost|gone)|lease (?:was )?(?:lost|expired)/i;
