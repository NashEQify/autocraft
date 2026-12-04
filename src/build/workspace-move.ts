// A session build pod (workspace-build.ts) must run on its workspace's node, since it mounts the workspace's local-path volume.
// When that node has no room for it (Unschedulable for MOVE_UNSCHEDULABLE_MS) or takes no pods (cordoned, not ready or tainted
// when the command starts), a command whose result is only its output and exit status (movableWhy) runs on another node:
//
// 1. Node: the warm cache reaches a pod only through its node's claim `craft-warm-<node>`, a hostPath volume pinned to that node
//    (warm-mount.ts), so a moved pod's node is fixed when the pod is made, and AutoCraft chooses it. Candidates are the other
//    nodes whose fresh warm status holds the repository's key, whose version decideWarm accepts for the workspace's toolchain,
//    CI env and target and was built from the working tree's Cargo.lock, and that take pods; the one with the most CPU not
//    requested by the build namespace's pods comes first. A moved pod Unschedulable for MOVE_UNSCHEDULABLE_MS is deleted and
//    the next candidate tried; the last one waits ("waiting for build room in the cluster"). A version the warm copy refuses
//    (it started cold) counts as tried too.
// 2. Pod: movedBuildPodSpec (workspace-pods.ts) on a volume of its own, its target and CARGO_HOME filled from that node's warm
//    version by the workspace pod's init containers, with the on-node pod's image, env and resources. The on-node pod stays
//    while the moved one starts: if it gets its node first, the moved one is deleted and the command runs where it was.
// 3. Tree: once the moved pod runs, the on-node pod is deleted and SNAPSHOT_SH in the workspace pod lists the working tree
//    through a temporary index (uncommitted and untracked files included, ignored ones not; the session's branch, HEAD and
//    index are untouched) and streams it as tar, with the external checkouts and the command's stdin file. The job pipes that
//    stream into RECEIVE_SH in the moved pod without holding more than PIPE_HIGH_BYTES of it. Every file arrives with a new
//    mtime, so cargo rebuilds the repository's own crates over the warm target and keeps the warm dependencies.
// 4. Call: the moved pod runs the command with `ws run --build-pod` on its own volume. The job copies the call's files back
//    into the workspace's call files (READ_SH, WRITE_SH: the start in the workspace pod's clock, the log as it grows, the
//    duration, exit and kill), so the workspace's helper and the session's tool result read it as for an on-node build pod.
//    The pod waits for that copy before it ends.
//
// A command that may write into the tree (formatters, generators, fixes, redirections, anything not known to only read it)
// waits for the workspace's node, and so does every command while the setting workspace_build_elsewhere is off, in a
// workspace without the CI layout, and in a repository without a usable warm version. The mover of a call runs in the job
// that made its build pod; a job that restarts resumes it from the pods it finds (the tree's arrival and the copied log are
// on the volumes, not in memory).
import type { Db } from "../db/index.ts";
import { envVar } from "../env.ts";
import { loadEnvs } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import { warmKeyOfRepo } from "../data/build/warm-key.ts";
import { nodeRefusal, podRequest, toCapNode } from "./capacity.ts";
import { envSettings } from "./envs.ts";
import { KubeError, type CapacityApi, type ConfigMapApi, type ExecResult, type KPod, type KubeApi } from "./kube-api.ts";
import { quantity } from "./pods.ts";
import { repoSizing } from "./sizing.ts";
import { COPY_MARK_FILE, decideWarm, type WarmUse } from "./warm-mount.ts";
import { STATUS_NAMESPACE, WarmStatus } from "./warm-status.ts";
import { workspaceEnvHash, workspaceStorageBytes } from "./workspace-layout.ts";
import { ciLayoutOf } from "./workspace-launch.ts";
import { BUILD_CONTAINER, buildCallOf, buildSelector, MOVED_LABEL, MOVED_RELAYED_FILE, MOVED_TREE_FILE, movedBuildPodSpec } from "./workspace-pods.ts";
import { cleanOutput, execInWorkspace, getWorkspace } from "./workspaces.ts";

/** How long a build pod waits Unschedulable before its command moves, and how often a mover looks. Tests shorten them. */
export const moveTiming = { unschedulableMs: 60_000, pollMs: 2000, relayMs: 1000, planEveryMs: 60_000 };
/** Bytes of the tree stream held between the workspace pod's exec and the moved pod's before the first is paused. */
const PIPE_HIGH_BYTES = 8 * 1024 * 1024;
/** Bytes of a call's log one copy pass moves. */
const RELAY_CHUNK = 1024 * 1024;
const CALLS = "/work/.ws/calls";
const TREE_TIMEOUT_MS = 30 * 60_000;

export type MoveIo = { db: Db; api: KubeApi; workspaceId: number };

// ---- which commands move ----------------------------------------------------------------------------------------

// Commands whose result is their output and exit status: they write only below the target dir and caches.
const READS_ONLY: readonly RegExp[] = [
  /^cargo(?:\s+(?:\+\S+|-\S+))*\s+(?:build|b|check|c|clippy|test|t|nextest|bench|doc)\b/,
  /^(?:npm|pnpm|yarn|bun)(?:\s+-\S+)*\s+(?:run\s+)?(?:test|check|typecheck)\b/,
  /^(?:npx\s+|pnpm\s+exec\s+)?(?:tsc|vitest|jest|pytest)\b/,
  /^node\b.*\s--test\b/,
  /^go\s+(?:test|vet)\b/,
];
// Forms of those that write into the tree.
const WRITES: readonly RegExp[] = [
  /(?:^|\s)--(?:fix|bless|update-snapshots?|updateSnapshot|out-dir|artifact-dir)\b/, /(?:^|\s)(?:fmt|fix)(?:\s|$)/, /(?:^|\s)-u(?:\s|$)/,
];
const TREE_ENV = /^(?:INSTA_UPDATE|INSTA_FORCE_PASS|UPDATE_EXPECT|TRYBUILD|BLESS|SNAPSHOTS|UPDATE_SNAPSHOTS?)=/;
// What may follow a build in a pipeline or list without writing anything.
const HARMLESS = /^(?:cd|true|pwd|echo|tail|head|grep|egrep|fgrep|rg|wc|sort|uniq|cut|tr)(?:\s|$)/;

/**
 * Null when `command` only reads the tree (a build, check, lint or test, alone or with `cd`, env assignments and output filters),
 * so it may run on another node; else why it waits for the workspace's node. When unsure, it waits.
 */
export function movableWhy(command: string): string | null {
  const text = command.replace(/(?:^|\s)(?:[12&]?>\s*\/dev\/null|2>&1|1>&2|>&2)(?=\s|$)/g, " ");
  if (/[`<>]|\$\(/.test(text)) return "it redirects output or runs a nested command, which may write into the tree";
  let builds = false;
  for (const part of text.split(/&&|\|\||[;\n|]/).map((x) => x.trim()).filter(Boolean)) {
    const words = part.split(/\s+/);
    let k = 0;
    for (; k < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]!); k++) if (TREE_ENV.test(words[k]!)) return `${words[k]!.split("=")[0]} may write into the tree`;
    const rest = words.slice(k).join(" ");
    if (!rest || HARMLESS.test(rest)) continue;
    const short = rest.length > 60 ? `${rest.slice(0, 57)}...` : rest;
    if (!READS_ONLY.some((re) => re.test(rest)) || WRITES.some((re) => re.test(rest)) || (/^(?:npx\s+|pnpm\s+exec\s+)?tsc\b/.test(rest) && !/--noEmit\b/.test(rest))) {
      return `\`${short}\` may write into the tree`;
    }
    builds = true;
  }
  return builds ? null : "it runs no build, check or test";
}

// ---- scripts --------------------------------------------------------------------------------------------------------

/** In the workspace pod: the sha256 of the working tree's Cargo.lock (`$1` the tree), nothing without one. */
const LOCK_SH = 'f=$1/Cargo.lock; [ -f "$f" ] && sha256sum "$f" | cut -d" " -f1; exit 0';

/**
 * In the workspace pod (`$1` the volume's root, the rest paths below it to add): the working tree as tar on stdout, its paths
 * under `src/`, then the external checkouts (`ext/`) and the extra paths. The tree is what `git add -A` puts in a temporary
 * index seeded from the session's own (so only changed files are hashed): tracked and untracked files, not ignored ones, and
 * Cargo.lock always. The session's index, HEAD and branch are untouched; the tree id goes to stderr.
 */
export const SNAPSHOT_SH = `set -e
root=$1; shift
cd "$root/src"
t=$root/.ws/tmp; mkdir -p "$t"
idx=$(mktemp "$t/snap-index.XXXXXX"); lst=$(mktemp "$t/snap-list.XXXXXX")
trap 'rm -f "$idx" "$idx.lock" "$lst"' EXIT
if [ -f .git/index ]; then cp .git/index "$idx"; else rm -f "$idx"; fi
GIT_INDEX_FILE=$idx; export GIT_INDEX_FILE
git add -A >&2
if [ -f Cargo.lock ]; then git add -f Cargo.lock >&2; fi
echo "snapshot of tree $(git write-tree)" >&2
git ls-files -z >"$lst"
tar -c -f - --null --no-recursion -T "$lst" --transform 's,^,src/,S'
cd "$root"
if [ -d ext ]; then tar -c -f - ext; fi
if [ $# -gt 0 ]; then tar -c -f - -- "$@"; fi`;

/**
 * In the moved pod (`$1` the volume's root): empties what an interrupted copy left (the target stays) and unpacks the stream,
 * every file with a new mtime.
 */
export const RECEIVE_SH = `set -e
cd "$1"
mkdir -p src ext .ws/tmp
find src/ -mindepth 1 -maxdepth 1 ! -name target -exec rm -rf {} +
find ext -mindepth 2 -maxdepth 2 -exec rm -rf {} +
tar -x -i -m -f - --no-same-owner --no-same-permissions --keep-directory-symlink`;

/**
 * In the moved pod: call `$2`'s state in calls dir `$1` and its log from byte `$3`, at most `$4` bytes. First line
 * `R <exit> <killed> <end> <start> <size> <bytes>` (`-` for a file not there), the bytes after it. The exit is read first, so
 * a log read with it is whole.
 */
export const READ_SH = `c=$1; n=$2; off=$3; cap=$4
v() { cat "$c/$n.$1" 2>/dev/null || echo -; }
x=$(v exit); k=0; [ -e "$c/$n.killed" ] && k=1; e=$(v end); s=$(v start)
sz=0; [ -f "$c/$n.log" ] && sz=$(wc -c <"$c/$n.log" | tr -d ' ')
take=$((sz - off)); [ "$take" -gt "$cap" ] && take=$cap; [ "$take" -lt 0 ] && take=0
printf 'R %s %s %s %s %s %s\\n' "$x" "$k" "$e" "$s" "$sz" "$take"
[ "$take" -gt 0 ] && tail -c +$((off + 1)) "$c/$n.log" | head -c "$take"
exit 0`;

/**
 * In the workspace pod: appends stdin to call `$2`'s log in calls dir `$1` when the log is `$3` bytes long (`?` only reports),
 * making the call first (`$4` the host, `$5` the limit, its start now in this pod's clock); with exit `$6` (not `-`) also ends
 * it: `$7` ms after its start, killed when `$8` is 1. Prints `size <log bytes|none>`, and ` done` once the call has an exit.
 */
export const WRITE_SH = `c=$1; n=$2; off=$3; host=$4; lim=$5; x=$6; dur=$7; k=$8
now() { read -r u _ </proc/uptime; f=\${u#*.}; case $f in 0?) f=\${f#0} ;; esac; echo $((\${u%.*} * 1000 + f * 10)); }
size() { wc -c <"$c/$n.log" | tr -d ' '; }
if [ ! -f "$c/$n.start" ]; then
  if [ "$off" != 0 ]; then cat >/dev/null; echo "size none"; exit 0; fi
  mkdir -p "$c" && echo "$lim" >"$c/$n.limit" && echo "$host" >"$c/$n.host" && : >"$c/$n.log" && now >"$c/$n.start" || exit 2
fi
if [ -f "$c/$n.exit" ]; then cat >/dev/null; echo "size $(size) done"; exit 0; fi
if [ "$off" = "?" ] || [ "$(size)" != "$off" ]; then cat >/dev/null; echo "size $(size)"; exit 0; fi
cat >>"$c/$n.log" || exit 2
if [ "$x" != - ]; then
  [ "$k" = 1 ] && : >"$c/$n.killed"
  echo $(($(cat "$c/$n.start") + dur)) >"$c/$n.end"
  echo "$x" >"$c/$n.exit.tmp" && mv "$c/$n.exit.tmp" "$c/$n.exit" || exit 2
  echo "size $(size) done"; exit 0
fi
echo "size $(size)"`;

// ---- the stream between two execs -----------------------------------------------------------------------------------

/** An async byte queue from one exec's stdout to another's stdin: `push` holds the writer while more than `high` bytes wait. */
class Pipe implements AsyncIterable<Buffer> {
  private q: Buffer[] = [];
  private bytes = 0;
  private ended = false;
  private closed = false;
  private err: Error | null = null;
  private wake: (() => void) | null = null;
  private room: { p: Promise<void>; release: () => void } | null = null;
  private readonly high: number;
  constructor(high: number) {
    this.high = high;
  }
  push(b: Buffer): Promise<void> | undefined {
    if (this.closed) return undefined;
    this.q.push(b);
    this.bytes += b.length;
    this.notify();
    if (this.bytes <= this.high) return undefined;
    if (!this.room) {
      let release = () => {};
      const p = new Promise<void>((r) => { release = r; });
      this.room = { p, release };
    }
    return this.room.p;
  }
  end(): void {
    this.ended = true;
    this.notify();
  }
  fail(e: Error): void {
    this.err = e;
    this.notify();
  }
  /** The reader is gone: what is queued and pushed later is dropped, and the writer is never held. */
  close(): void {
    this.closed = true;
    this.q = [];
    this.bytes = 0;
    this.freeRoom();
  }
  private notify(): void {
    this.wake?.();
    this.wake = null;
  }
  private freeRoom(): void {
    this.room?.release();
    this.room = null;
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Buffer> {
    for (;;) {
      if (this.err) throw this.err;
      const b = this.q.shift();
      if (b) {
        this.bytes -= b.length;
        if (this.bytes <= this.high / 2) this.freeRoom();
        yield b;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((r) => { this.wake = r; });
    }
  }
}

// ---- the mover ----------------------------------------------------------------------------------------------------

type Relay = { off: number | null; tree: boolean | null; treeFailures: number };
type Move = {
  /** What the call waits for while it moves; null once the moved pod runs it and its files are copied back. */
  why: string | null;
  /** Why the call does not move (it waits for the workspace's node), or null. */
  note: string | null;
  ready: boolean;
  stopped: boolean;
  relay: Relay;
  done: Promise<void>;
};
const moves = new Map<string, Move>();
/** Calls whose moved pod runs them and whose start is in the workspace's call files, oldest first (kept after their mover ends). */
const started = new Set<string>();
const markStarted = (k: string) => {
  started.add(k);
  if (started.size > 1000) started.delete(started.values().next().value!);
};
const failedAt = new Map<string, number>();
const keyOf = (id: number, n: number) => `${id}:${n}`;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown): string => cleanOutput(Buffer.from(e instanceof Error ? e.message : String(e))).slice(0, 300);
const isMoved = (p: KPod): boolean => !!p.metadata.labels?.[MOVED_LABEL];
const scheduled = (p: KPod): boolean => !!p.spec?.nodeName || p.status?.conditions?.some((c) => c.type === "PodScheduled" && c.status === "True") === true;

/** When `p` was first found Unschedulable (its condition's transition time, else `seen`), or null while it is not. */
function unschedulableSince(p: KPod, seen: number): number | null {
  const c = p.status?.conditions?.find((x) => x.type === "PodScheduled");
  if (p.status?.phase !== "Pending" || c?.status !== "False" || c.reason !== "Unschedulable") return null;
  const t = Date.parse(c.lastTransitionTime ?? "");
  return Number.isFinite(t) ? Math.min(t, seen) : seen;
}

/**
 * Starts watching call `n`'s build pod in this process, unless something already does: it moves the call to another node when
 * its node has no room, and copies a moved call's files back. A watcher that failed is started again after 30 seconds.
 */
export function watchBuild(io: MoveIo, n: number): void {
  const k = keyOf(io.workspaceId, n);
  if (moves.has(k) || Date.now() - (failedAt.get(k) ?? -Infinity) < 30_000) return;
  const m: Move = { why: null, note: null, ready: false, stopped: false, relay: { off: null, tree: null, treeFailures: 0 }, done: Promise.resolve() };
  moves.set(k, m);
  m.done = runMove(io, n, m).catch((e: unknown) => {
    failedAt.set(k, Date.now());
    m.note = `moving it failed: ${errText(e)}`;
  }).finally(() => {
    if (moves.get(k) === m) moves.delete(k);
  });
}

/**
 * What call `n` waits for when `pod` is its moved build pod: the mover's wait, or null once the pod runs the call and the
 * workspace has its files. Undefined for an on-node pod. A moved pod no mover in this process follows (the job restarted) gets one.
 */
export function moveWait(io: MoveIo, n: number, pod: KPod): string | null | undefined {
  if (!isMoved(pod)) return undefined;
  const k = keyOf(io.workspaceId, n);
  if (started.has(k) || pod.status?.phase === "Succeeded" || pod.status?.phase === "Failed") return null;
  const m = moves.get(k);
  if (!m) watchBuild(io, n);
  return m?.ready ? null : m?.why ?? `moving the build to ${pod.metadata.labels![MOVED_LABEL]}`;
}

/** Whether a mover in this process follows call `n`. */
export const watched = (io: MoveIo, n: number): boolean => moves.has(keyOf(io.workspaceId, n));

/** Why call `n` waits for its workspace's node instead of moving, or null. */
export const moveNote = (io: MoveIo, n: number): string | null => moves.get(keyOf(io.workspaceId, n))?.note ?? null;

/** Stops the mover of call `n` (no new pod, no copy); waits for it at most `ms`. */
export async function haltMove(io: MoveIo, n: number, ms = 20_000): Promise<void> {
  const m = moves.get(keyOf(io.workspaceId, n));
  if (!m) return;
  m.stopped = true;
  await Promise.race([m.done, pause(ms)]);
}

async function placeOf(io: MoveIo) {
  const w = await getWorkspace(io.db, io.workspaceId);
  if (!w) return null;
  const s = envSettings((await loadEnvs(io.db, { ids: [w.env_id] }))[0] ?? { settings: null });
  return { w, s, ns: s.namespace };
}
type Place = NonNullable<Awaited<ReturnType<typeof placeOf>>>;

async function runMove(io: MoveIo, n: number, m: Move): Promise<void> {
  const at = await placeOf(io);
  if (!at) return;
  const { ns } = at;
  // A node that takes no pods when the command starts moves it at once.
  let nodeBad: string | null = null;
  if (at.w.node) {
    try {
      const node = await io.api.getNode(at.w.node);
      nodeBad = node ? nodeRefusal(node) : null;
    } catch {
      // Not readable: the scheduler's verdict decides.
    }
  }
  const seen = new Map<string, number>();
  const tried: string[] = [];
  let candidates: WarmUse[] = [];
  let plannedAt = -Infinity;
  let readFailing: number | null = null;
  for (;;) {
    if (m.stopped) return;
    let pods: KPod[];
    try {
      pods = (await io.api.listPods(ns, buildSelector(io.workspaceId, n))).filter((p) => !p.metadata.deletionTimestamp);
      readFailing = null;
    } catch (e) {
      readFailing ??= Date.now();
      if (Date.now() - readFailing > 10 * 60_000) throw e;
      await pause(moveTiming.pollMs);
      continue;
    }
    const onNode = pods.find((p) => !isMoved(p));
    const moved = pods.find(isMoved);
    if (moved) {
      const r = await followMoved(io, at, n, m, moved, onNode, tried, candidates.length > 0);
      if (r === "done") return;
      await pause(m.ready ? moveTiming.relayMs : moveTiming.pollMs);
      continue;
    }
    if (!onNode || onNode.status?.phase !== "Pending" || scheduled(onNode)) return;
    const since = unschedulableSince(onNode, seen.get(onNode.metadata.name) ?? Date.now());
    if (since === null) seen.delete(onNode.metadata.name);
    else seen.set(onNode.metadata.name, since);
    if (nodeBad === null && (since === null || Date.now() - since < moveTiming.unschedulableMs)) {
      await pause(moveTiming.pollMs);
      continue;
    }
    if (Date.now() - plannedAt >= moveTiming.planEveryMs) {
      plannedAt = Date.now();
      const plan = await planMove(io, at, onNode, tried).catch((e: unknown) => ({ candidates: [] as WarmUse[], why: `the move could not be planned: ${errText(e)}` }));
      candidates = plan.candidates;
      m.note = plan.why;
    }
    const use = candidates[0];
    if (!use) {
      await pause(moveTiming.pollMs);
      continue;
    }
    const made = await createMoved(io, at, onNode, use);
    if (made === "quota") m.why = "waiting for build quota (the namespace's resource quota is used up)";
    else {
      candidates.shift();
      if (made !== "ok") {
        tried.push(use.node);
        m.note = made;
      } else m.why = `moving the build to ${use.node}: waiting for its pod to start there`;
    }
    await pause(moveTiming.pollMs);
  }
}

/** The other nodes call `onNode`'s command may move to, best first, or why it waits for its own node. */
async function planMove(io: MoveIo, at: Place, onNode: KPod, tried: readonly string[]): Promise<{ candidates: WarmUse[]; why: string | null }> {
  const none = (why: string) => ({ candidates: [], why });
  if (!(await readConfig(io.db, [SETTINGS.workspaceBuildElsewhere.name])).workspaceBuildElsewhere) return none("the setting workspace_build_elsewhere is off");
  const call = buildCallOf(onNode);
  const container = onNode.spec?.containers?.[0] as { image?: string; resources?: { limits?: Record<string, string> } } | undefined;
  if (!call || !container?.image) return none("its build pod names no command");
  const no = movableWhy(call.command);
  if (no) return none(no);
  const w = await getWorkspace(io.db, io.workspaceId);
  const ci = w ? ciLayoutOf(w) : null;
  if (!w || !ci) return none("the workspace does not build at the CI paths");
  const sizing = await repoSizing(io.db, w.repo);
  if (sizing.warmTarget === "none") return none("the repository has no warm cache");
  const warm = warmOf(io.api);
  if (!warm) return none("the warm caches cannot be read");
  await warm.refresh();
  const lock = await treeLock(io);
  if (!lock) return none("the working tree has no Cargo.lock");
  const key = warmKeyOfRepo(w.repo);
  const { free, refused } = await nodesOf(io.api, at.ns);
  const out: WarmUse[] = [];
  let why: string | null = null;
  for (const n of warm.warmNodesFor(key)) {
    if (n.node === w.node || tried.includes(n.node)) continue;
    const no = refused.get(n.node);
    if (no) {
      why ??= `${n.node} is ${no}`;
      continue;
    }
    if (n.cargoLock !== lock) {
      why ??= `the warm copy on ${n.node} was built from another Cargo.lock`;
      continue;
    }
    const d = decideWarm({
      target: sizing.warmTarget, key, node: n.node, status: n, image: container.image, toolchain: warm.toolchainOf(container.image), envHash: workspaceEnvHash(ci.prepared),
      checkout: ci.checkout, cargoLock: lock, memoryLimitBytes: quantity(container.resources?.limits?.memory ?? "0"), memoryRoomBytes: null, nodeMaxBytes: null,
    });
    if (d.use) out.push(d.use);
    else why ??= d.why;
  }
  out.sort((a, b) => (free.get(b.node) ?? -Infinity) - (free.get(a.node) ?? -Infinity) || a.node.localeCompare(b.node));
  return out.length ? { candidates: out, why: null } : none(why ?? (tried.length ? `it was tried on ${tried.join(", ")}` : `no other node holds a warm copy of ${key}`));
}

const warmStatuses = new WeakMap<object, WarmStatus>();
/** This process's read of the nodes' warm status, or null when the API cannot list ConfigMaps. */
function warmOf(api: KubeApi): WarmStatus | null {
  const cm = api as KubeApi & Partial<ConfigMapApi>;
  if (typeof cm.listConfigMaps !== "function") return null;
  let w = warmStatuses.get(api);
  if (!w) {
    w = new WarmStatus({ listConfigMaps: cm.listConfigMaps.bind(cm) }, { namespace: envVar("WARM_STATUS_NAMESPACE") ?? STATUS_NAMESPACE });
    warmStatuses.set(api, w);
  }
  return w;
}

/** Each node's CPU (millicores) that the build namespace's pods do not request, and the nodes that take no pods with why. */
async function nodesOf(api: KubeApi, ns: string): Promise<{ free: Map<string, number>; refused: Map<string, string> }> {
  const cap = api as KubeApi & Partial<CapacityApi>;
  const free = new Map<string, number>(), refused = new Map<string, string>();
  if (typeof cap.listNodes !== "function" || typeof cap.listNamespacePods !== "function") return { free, refused };
  try {
    const [nodes, pods] = await Promise.all([cap.listNodes(), cap.listNamespacePods(ns)]);
    const used = new Map<string, number>();
    for (const p of pods) if (p.spec?.nodeName) used.set(p.spec.nodeName, (used.get(p.spec.nodeName) ?? 0) + podRequest(p.spec).cpu);
    for (const n of nodes) {
      free.set(n.metadata.name, toCapNode(n).allocatable.cpu - (used.get(n.metadata.name) ?? 0));
      const why = nodeRefusal(n);
      if (why) refused.set(n.metadata.name, why);
    }
  } catch {
    // Unknown room: the warm order stands, and the scheduler's verdict decides.
  }
  return { free, refused };
}

async function treeLock(io: MoveIo): Promise<string | null> {
  const r = await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", LOCK_SH, "lock", "/work/src"], { maxOut: 4096, timeoutMs: 60_000 });
  const h = r.exitCode === 0 ? r.stdout.toString("utf8").trim() : "";
  return /^[0-9a-f]{64}$/.test(h) ? h : null;
}

/** Makes the moved pod of `onNode`'s call on `use.node`: "ok", "quota" (try again), or why it could not. */
async function createMoved(io: MoveIo, at: Place, onNode: KPod, use: WarmUse): Promise<"ok" | "quota" | string> {
  const w = await getWorkspace(io.db, io.workspaceId);
  const ci = w ? ciLayoutOf(w) : null;
  const call = buildCallOf(onNode);
  const container = onNode.spec?.containers?.[0] as { image?: string; env?: unknown; resources?: { requests?: Record<string, string>; limits?: Record<string, string> } } | undefined;
  const appImage = (onNode.spec?.initContainers?.[0] as { image?: string } | undefined)?.image;
  const lock = await treeLock(io);
  if (!w || !ci || !call || !container?.image || !appImage || !lock) return "the workspace or its build pod changed";
  const spec = movedBuildPodSpec({
    s: at.s, name: `${onNode.metadata.name}-m${Date.now().toString(36)}`, labels: onNode.metadata.labels ?? {}, appImage, ci, use, cargoLock: lock,
    storageBytes: workspaceStorageBytes(quantity(at.s.workspaceStorage), "pvc", use.bytes),
    container: { image: container.image, env: container.env, resources: container.resources }, ...call,
  });
  try {
    await io.api.createPod(at.ns, spec);
    return "ok";
  } catch (e) {
    if (e instanceof KubeError && e.status === 403 && /exceeded quota/i.test(e.message)) return "quota";
    return `its pod on ${use.node} could not be made: ${errText(e)}`;
  }
}

const execMoved = (io: MoveIo, ns: string, pod: string, argv: string[], o: { stdin?: Buffer | AsyncIterable<Buffer>; maxOut?: number; timeoutMs?: number } = {}): Promise<ExecResult> =>
  io.api.exec(ns, pod, BUILD_CONTAINER, argv, { maxOut: o.maxOut ?? 64 * 1024, timeoutMs: o.timeoutMs ?? 60_000, ...(o.stdin ? { stdin: o.stdin } : {}) });

/** One look at moved pod `moved`: "done" when nothing more is to do, "wait" otherwise (a pod deleted for the next node included). */
async function followMoved(io: MoveIo, at: Place, n: number, m: Move, moved: KPod, onNode: KPod | undefined, tried: string[], more: boolean): Promise<"done" | "wait"> {
  const node = moved.metadata.labels![MOVED_LABEL]!;
  const name = moved.metadata.name;
  const drop = async (why: string | null) => {
    await io.api.deletePod(at.ns, name, { graceSec: 1 }).catch(() => {});
    if (!tried.includes(node)) tried.push(node);
    if (why) m.note = why;
    m.why = null;
  };
  // The on-node pod got its node before the tree moved: the command runs there.
  if (onNode && scheduled(onNode)) {
    await drop(null);
    return "done";
  }
  if (!scheduled(moved)) {
    const sched = moved.status?.conditions?.find((c) => c.type === "PodScheduled");
    const t = Date.parse(sched?.lastTransitionTime ?? moved.metadata.creationTimestamp ?? "");
    if (more && onNode && Number.isFinite(t) && Date.now() - t >= moveTiming.unschedulableMs) {
      await drop(null);
      return "wait";
    }
    const msg = sched?.message ? ` (${cleanOutput(Buffer.from(sched.message)).slice(0, 200)})` : "";
    m.why = more ? `moving the build to ${node}: waiting for room there${msg}` : `waiting for build room in the cluster: none on ${at.w.node ?? "the workspace's node"} nor on ${node}${msg}`;
    return "wait";
  }
  const phase = moved.status?.phase;
  if (phase === "Pending") {
    m.why = `moving the build to ${node}: its pod is starting and copying the warm cache`;
    return "wait";
  }
  if (phase !== "Running") return "done";
  const st = m.relay;
  if (st.tree === null) {
    const r = await execMoved(io, at.ns, name, ["sh", "-c", '[ -e "$1" ] && echo yes || echo no', "has", MOVED_TREE_FILE]);
    if (r.exitCode !== 0) return "wait";
    st.tree = r.stdout.toString("utf8").trim() === "yes";
  }
  if (!st.tree) {
    if (onNode) {
      // A cold start would rebuild everything: another node, or the workspace's own, does better.
      const mark = await execMoved(io, at.ns, name, ["sh", "-c", 'cat "$1" 2>/dev/null; exit 0', "mark", `/work/${COPY_MARK_FILE}`]);
      type Mark = { state?: string; why?: string };
      let copy: Mark | null;
      try {
        copy = JSON.parse(mark.stdout.toString("utf8")) as Mark | null;
      } catch {
        copy = null;
      }
      if (copy?.state !== "done") {
        await drop(`the warm copy on ${node} started cold${copy?.why ? ` (${copy.why})` : ""}`);
        return "wait";
      }
      // The scheduler may place the on-node pod at any moment until it is gone: one more look first.
      const now = (await io.api.listPods(at.ns, buildSelector(io.workspaceId, n))).find((p) => p.metadata.name === onNode.metadata.name);
      if (now && scheduled(now)) {
        await drop(null);
        return "done";
      }
      if (now) await io.api.deletePod(at.ns, now.metadata.name, { graceSec: 0 });
    }
    m.why = `moving the build to ${node}: copying the working tree there`;
    const err = await sendTree(io, at.ns, name, buildCallOf(moved)?.stdinFile ?? null);
    if (err) {
      // The pod waits for the tree; three failed copies end it, and the call fails as its pod gone before it ran.
      if (++st.treeFailures >= 3) {
        m.note = `the working tree could not be copied to ${node}: ${err}`;
        await io.api.deletePod(at.ns, name, { graceSec: 1 }).catch(() => {});
        return "done";
      }
      return "wait";
    }
    const ok = await execMoved(io, at.ns, name, ["sh", "-c", ': >"$1"', "ok", MOVED_TREE_FILE]);
    if (ok.exitCode !== 0) return "wait";
    st.tree = true;
  }
  const r = await relayPass(io, at.ns, moved, n, st);
  if (r === "started" || r === "done") {
    markStarted(keyOf(io.workspaceId, n));
    m.ready = true;
    m.why = null;
  }
  if (r !== "done") return "wait";
  await execMoved(io, at.ns, name, ["sh", "-c", ': >"$1"', "relayed", MOVED_RELAYED_FILE]).catch(() => undefined);
  return "done";
}

/** Streams the workspace's tree into moved pod `pod`; null when both ends finished well, else why not. */
async function sendTree(io: MoveIo, ns: string, pod: string, stdinFile: string | null): Promise<string | null> {
  const pipe = new Pipe(PIPE_HIGH_BYTES);
  const extra = stdinFile?.startsWith("/work/") ? [stdinFile.slice("/work/".length)] : [];
  const send = execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", SNAPSHOT_SH, "snapshot", "/work", ...extra], {
    onStdout: (b) => pipe.push(b), maxOut: 64 * 1024, timeoutMs: TREE_TIMEOUT_MS,
  }).then((r) => {
    if (r.exitCode === 0 && !r.error) pipe.end();
    else pipe.fail(new Error(r.error ?? `exit ${r.exitCode}`));
    return r;
  }, (e: unknown) => {
    pipe.fail(e instanceof Error ? e : new Error(String(e)));
    throw e;
  });
  const recv = execMoved(io, ns, pod, ["sh", "-c", RECEIVE_SH, "receive", "/work"], { stdin: pipe, timeoutMs: TREE_TIMEOUT_MS }).finally(() => pipe.close());
  const [s, r] = await Promise.allSettled([send, recv]);
  const bad = (x: PromiseSettledResult<ExecResult>, side: string): string | null => {
    if (x.status === "rejected") return `${side}: ${errText(x.reason)}`;
    if (x.value.exitCode === 0 && !x.value.error) return null;
    return `${side}: ${x.value.error ?? `exit ${x.value.exitCode}`}${x.value.stderr.length ? ` (${cleanOutput(x.value.stderr).trim().slice(-200)})` : ""}`;
  };
  return bad(s, "the snapshot in the workspace") ?? bad(r, "the unpack in the moved pod");
}

/**
 * One copy of call `n`'s files from moved pod `pod` to the workspace: "waiting" while the pod has not started the call,
 * "started" while it runs (its start and log so far copied), "done" once its end is copied too.
 */
async function relayPass(io: MoveIo, ns: string, moved: KPod, n: number, st: Relay): Promise<"waiting" | "started" | "done"> {
  const pod = moved.metadata.name;
  const write = async (off: string, extra: string[], stdin: Buffer): Promise<{ size: number | null; done: boolean } | null> => {
    const r = await execInWorkspace(io.db, io.api, io.workspaceId, ["sh", "-c", WRITE_SH, "write", CALLS, String(n), off, ...extra], { stdin, maxOut: 4096, timeoutMs: 60_000 });
    const m = /^size (\d+|none)( done)?/.exec(r.stdout.toString("utf8"));
    if (r.exitCode !== 0 || !m) return null;
    return { size: m[1] === "none" ? null : Number(m[1]), done: !!m[2] };
  };
  const host = pod.slice(0, 63);
  if (st.off === null) {
    const w = await write("?", [host, "0", "-", "0", "0"], Buffer.alloc(0));
    if (!w) return "waiting";
    if (w.done) return "done";
    st.off = w.size;
  }
  const off = st.off ?? 0;
  const r = await execMoved(io, ns, pod, ["sh", "-c", READ_SH, "read", CALLS, String(n), String(off), String(RELAY_CHUNK)], { maxOut: RELAY_CHUNK + 4096, timeoutMs: 60_000 });
  const nl = r.stdout.indexOf(10);
  const h = nl < 0 ? null : /^R (\S+) ([01]) (\S+) (\S+) (\d+) (\d+)$/.exec(r.stdout.subarray(0, nl).toString("utf8"));
  if (r.exitCode !== 0 || !h) return st.off === null ? "waiting" : "started";
  const [, exit, killed, end, start, size, take] = h;
  if (start === "-") return "waiting";
  const bytes = r.stdout.subarray(nl + 1);
  if (bytes.length !== Number(take)) return "started";
  const last = exit !== "-" && off + bytes.length === Number(size);
  const dur = last && /^\d+$/.test(end!) && /^\d+$/.test(start!) ? String(Math.max(0, Number(end) - Number(start))) : "0";
  const limit = String(buildCallOf(moved)?.limitSec ?? 0);
  const w = await write(String(off), [host, limit, last ? exit! : "-", dur, killed!], bytes);
  if (!w) return "started";
  st.off = w.size;
  return w.done ? "done" : "started";
}

/**
 * Copies the end of call `n` from moved pod `pod` to the workspace after a kill there, and lets the pod end. False when the
 * workspace still lacks the call's end.
 */
export async function finishMoved(io: MoveIo, ns: string, pod: KPod, n: number): Promise<boolean> {
  const st: Relay = { off: null, tree: true, treeFailures: 0 };
  for (let i = 0; i < 10; i++) {
    if ((await relayPass(io, ns, pod, n, st).catch(() => "waiting" as const)) === "done") {
      await execMoved(io, ns, pod.metadata.name, ["sh", "-c", ': >"$1"', "relayed", MOVED_RELAYED_FILE]).catch(() => undefined);
      return true;
    }
    await pause(500);
  }
  return false;
}
