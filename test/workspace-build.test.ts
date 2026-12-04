// A session's heavy shell command runs in a build pod of its own, not in the workspace pod: a fake Kubernetes API runs the
// real helper locally (deploy/container/ws, /work mapped to a scratch directory) for the workspace pod's execs, and runs the
// build pod's own command the same way once the pod "starts". The pod mounts the workspace's volume with the workspace's
// isolation and the repository's build size; while the node has no room the command waits and says so; its output and exit
// status come back as the tool result; the workspace pod is never resized.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { createEnv, envSettings } from "../src/build/envs.ts";
import { KubeError, type ExecOptions, type ExecResult, type KPod, type KubeApi } from "../src/build/kube-api.ts";
import { quantity } from "../src/build/pods.ts";
import { WS_POD_PATH } from "../src/build/workspace.ts";
import { heavyCpuM } from "../src/build/workspace-cpu.ts";
import { BUILD_CONTAINER, workspacePodSpec } from "../src/build/workspace-pods.ts";
import { WorkspaceSession } from "../src/build/workspace-tools.ts";
import { createWorkspace, moveWorkspace } from "../src/build/workspaces.ts";
import { loadEnvs } from "../src/data/build/index.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { SCRATCH } from "./scratch.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workspace-build-"));
const root = join(dir, "work");
for (const d of ["src", "home", ".ws/calls"]) mkdirSync(join(root, d), { recursive: true });
const db = await connectDb(join(dir, "ws.db"));
after(async () => await db.close());
const helper = new URL("../deploy/container/ws", import.meta.url).pathname;
const local = (p: string) => (p === WS_POD_PATH ? helper : p === "/work" || p.startsWith("/work/") ? root + p.slice(5) : p);
const run = (argv: string[], stdin?: Buffer) => {
  const p = spawn(argv[0]!, argv.slice(1), { env: { ...process.env, WS_ROOT: root } });
  const out: Buffer[] = [];
  p.stdout.on("data", (b: Buffer) => out.push(b));
  p.stdin.end(stdin);
  return new Promise<{ code: number | null; stdout: Buffer }>((r) => p.on("close", (code) => r({ code, stdout: Buffer.concat(out) })));
};

type Spec = { metadata: { name: string; labels: Record<string, string> }; spec: any };

class BuildKube implements Partial<KubeApi> {
  created: Spec[] = [];
  resized = 0;
  buildExecs: string[][] = [];
  builds = new Map<string, KPod>();
  /** List reads a build pod stays unscheduled for. */
  pendingReads = 2;
  /** Creates the namespace's quota refuses before one goes through. */
  quotaRefusals = 0;
  /** Reads of the build pods that fail before they answer. */
  listFailures = 0;
  async listPods(_ns: string, selector: string): Promise<KPod[]> {
    // Every workspace of the test runs in the one workspace pod ws-1.
    if (!selector.includes("workspace-build")) return [{ metadata: { name: "ws-1", labels: { "craft.build/workspace": /craft\.build\/workspace=(\d+)/.exec(selector)?.[1] ?? "1" } }, status: { phase: "Running" } } as KPod];
    if (this.listFailures > 0 && this.listFailures--) throw new KubeError(503, "the API server is restarting");
    const call = /build-call=(\d+)/.exec(selector)?.[1];
    const pods = [...this.builds.values()].filter((p) => !call || p.metadata.labels?.["craft.build/build-call"] === call);
    for (const p of pods) if (p.status?.phase === "Pending" && this.pendingReads-- <= 0) this.start(p);
    return pods;
  }
  async createPod(_ns: string, pod: object): Promise<void> {
    if (this.quotaRefusals > 0 && this.quotaRefusals--) throw new KubeError(403, "pods \"x\" is forbidden: exceeded quota: craft-builds, requested: cpu=4");
    const spec = pod as Spec;
    this.created.push(spec);
    this.builds.set(spec.metadata.name, {
      metadata: { name: spec.metadata.name, labels: spec.metadata.labels }, spec: {},
      status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/3 nodes are available: 1 Insufficient cpu." }] },
    });
  }
  private start(p: KPod): void {
    p.spec = { nodeName: "node-a" };
    p.status = { phase: "Running", startTime: new Date().toISOString() };
    const c = this.created.find((x) => x.metadata.name === p.metadata.name)!.spec.containers[0];
    // The pod's own display stays out of the test: it would start on this machine.
    const argv = (c.command as string[]).map((a, i) => (i === 2 ? a.replace(/if command -v Xvfb[\s\S]*?\nfi\n/, "") : local(a)));
    assert.ok(!argv[2]!.includes("Xvfb"));
    void run(argv).then(() => { p.status = { phase: "Succeeded" }; });
  }
  async exec(_ns: string, pod: string, container: string, argv: string[], o: ExecOptions): Promise<ExecResult> {
    assert.equal(argv[0], WS_POD_PATH);
    assert.ok(pod === "ws-1" || container === BUILD_CONTAINER, `exec in ${pod}/${container}`);
    if (container === BUILD_CONTAINER) this.buildExecs.push(argv.slice(1));
    const r = await run(["sh", helper, ...argv.slice(1).map(local)], Buffer.isBuffer(o.stdin) ? o.stdin : undefined);
    return { exitCode: r.code, stdout: r.stdout, stderr: Buffer.alloc(0), truncated: false };
  }
  async resizePodCpu(): Promise<KPod> {
    this.resized++;
    throw new Error("resize refused in this test");
  }
  async deletePod(_ns: string, name: string): Promise<void> {
    this.builds.delete(name);
  }
  async podLog(): Promise<string> {
    return "";
  }
}
const kube = new BuildKube();
const api = kube as unknown as KubeApi;

await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test", toolchainImages: { "rust-stable": "toolchain:test" } } }, "op");
await db.script("INSERT INTO tracked_repos (name, pipeline) VALUES ('open-app', 1)");
await putRepos(db, { name: "open-app" });
const ws = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "test" });
await moveWorkspace(db, ws, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
const s = envSettings((await loadEnvs(db, { ids: ["pods"] }))[0]!);

test("a heavy command runs in a build pod on the workspace's volume, waits for room by name, and returns its output and exit status", async () => {
  writeFileSync(join(root, "src/ci.sh"), "echo building in $(pwd)\necho to stderr >&2\nexit 3\n");
  const args = { command: "sh ./ci.sh", timeout_sec: 60 };
  const row = Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool: "shell", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id);
  const r = await new WorkspaceSession(db, api, ws).call("shell", args, row);

  assert.match(r.text, /^exited 3 after/, r.text);
  assert.ok(r.text.includes(`building in ${root}/src`) && r.text.includes("to stderr"), r.text);
  assert.match(r.text, /waited .* for the build pod: waiting for cluster room on node-a/, "the wait for room is named in the result");
  assert.equal(kube.resized, 0, "the workspace pod keeps its idle size");

  assert.equal(kube.created.length, 1);
  const pod = kube.created[0]!;
  const ws1 = workspacePodSpec({ s, envId: "pods", id: ws, appImage: "autocraft:test", toolchainImage: "toolchain:test", toolchain: "rust-stable", limits: { deadlineSec: 3600 } });
  // The workspace's isolation: no token, no service links, its network class, uid and priority, the same volume and paths.
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(pod.spec.enableServiceLinks, false);
  assert.equal(pod.metadata.labels["craft.build/network"], ws1.metadata.labels["craft.build/network"]);
  assert.deepEqual(pod.spec.securityContext, ws1.spec.securityContext);
  assert.equal(pod.spec.priorityClassName, ws1.spec.priorityClassName);
  assert.deepEqual(pod.spec.volumes.find((v: any) => v.name === "work"), { name: "work", persistentVolumeClaim: { claimName: "ws-1" } });
  const c = pod.spec.containers[0];
  assert.deepEqual(c.volumeMounts.map((m: any) => m.mountPath), ws1.spec.containers[0]!.volumeMounts.map((m: any) => m.mountPath));
  assert.ok(!JSON.stringify(pod).includes("secretKeyRef") && !JSON.stringify(pod).includes("\"secret\""), "no secrets reach the pod");
  // Its own request: the repository's build size, a limit above it, and jobs and test threads at the request.
  const cpuM = heavyCpuM(s, {});
  assert.equal(c.resources.requests.cpu, `${cpuM}m`);
  assert.ok(quantity(c.resources.limits.cpu) > quantity(c.resources.requests.cpu));
  assert.ok(quantity(c.resources.requests.cpu) > quantity(s.workspaceCpuRequest), "it requests more than the idle workspace");
  const env = Object.fromEntries(c.env.map((e: { name: string; value: string }) => [e.name, e.value]));
  assert.equal(env.CARGO_BUILD_JOBS, String(Math.ceil(cpuM / 1000)));
  assert.equal(env.RUST_TEST_THREADS, env.CARGO_BUILD_JOBS);
});

test("a background heavy command reports its wait for room, then runs, and shell_kill stops it in its build pod", async () => {
  writeFileSync(join(root, "src/test.sh"), "echo started\nsleep 30\n");
  const session = new WorkspaceSession(db, api, ws);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  kube.pendingReads = 1000;
  const { id } = JSON.parse((await call("shell", { command: "sh ./test.sh", background: true })).text) as { id: number };
  const waiting = await call("shell_status", { id, wait_sec: 0 });
  assert.match(waiting.text, /waiting for cluster room on node-a.*has not started/, waiting.text);

  kube.pendingReads = 0;
  let st = await call("shell_status", { id, wait_sec: 5 });
  for (let i = 0; i < 10 && !/started/.test(st.text); i++) st = await call("shell_status", { id, wait_sec: 2 });
  assert.match(st.text, /^running for .*\nstarted/, st.text);

  const killed = await call("shell_kill", { id });
  assert.match(killed.text, /^killed after/, killed.text);
  assert.deepEqual(kube.buildExecs.at(-1)?.[0], "kill", "the kill goes to the build pod that runs the command");
  assert.equal(kube.resized, 0);
});

test("a foreground command still waiting for room at its bound goes on in the background, and shell_status later returns its output and exit status", async () => {
  writeFileSync(join(root, "src/check.sh"), "echo checked\nexit 4\n");
  const session = new WorkspaceSession(db, api, ws);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: ws, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  kube.pendingReads = 1000;
  // A 1-second limit makes the bound 1 second of waiting.
  const queued = await call("shell", { command: "sh ./check.sh", timeout_sec: 1 });
  assert.ok(!queued.isError, queued.text);
  assert.match(queued.text, /^queued: waiting for cluster room on node-a/, queued.text);
  const id = Number(/shell call (\d+)/.exec(queued.text)?.[1]);
  assert.ok(id > 0 && queued.text.includes("shell_status"), queued.text);
  assert.match((await call("shell_status", { id, wait_sec: 0 })).text, /waiting for cluster room/);

  kube.pendingReads = 0;
  let st = await call("shell_status", { id, wait_sec: 5 });
  for (let i = 0; i < 10 && /^(running|waiting|the build pod)/.test(st.text); i++) st = await call("shell_status", { id, wait_sec: 2 });
  assert.match(st.text, /^exited 4 after .*\nchecked/, st.text);
});

const shellCall = async (args: Record<string, unknown>) => await new WorkspaceSession(db, api, ws).call("shell", args, Number((await db.get(db.k.insertInto("workspace_calls")
  .values({ workspace_id: ws, tool: "shell", args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));

test("a background heavy command behind the workspace's other build pod is refused at once", async () => {
  kube.builds.set("ws-1-build-9999", { metadata: { name: "ws-1-build-9999", labels: { "craft.build/workspace-build": "1", "craft.build/build-call": "9999" } }, spec: { nodeName: "node-a" }, status: { phase: "Running" } });
  const before = kube.created.length;
  const from = Date.now();
  const r = await shellCall({ command: "sh ./ci.sh", background: true });
  kube.builds.delete("ws-1-build-9999");
  assert.ok(r.isError && /^not run: the workspace's other build command/.test(r.text), r.text);
  assert.ok(Date.now() - from < 1500, "no wait");
  assert.equal(kube.created.length, before);
});

test("a pod the namespace's quota refuses is a named wait, made once the quota lets it, through a failed read", async () => {
  kube.quotaRefusals = 2;
  kube.listFailures = 1;
  kube.pendingReads = 0;
  const r = await shellCall({ command: "sh ./ci.sh", timeout_sec: 60 });
  assert.match(r.text, /^exited 3 after/, r.text);
  assert.match(r.text, /waiting for build quota/, "the wait is named");
  assert.equal(kube.quotaRefusals, 0);
  // The quota hold ended with the command: the next one is not kept behind it.
  const next = await shellCall({ command: "sh ./ci.sh", timeout_sec: 60 });
  assert.match(next.text, /^exited 3 after/, next.text);
});

test("commands that start a server, send work to the background or ask for the workspace stay in the workspace pod", async () => {
  const before = kube.created.length;
  for (const args of [{ command: "sh ./ci.sh & wait" }, { command: "cargo run --bin app" }, { command: "sh ./ci.sh", in_workspace: true }]) {
    const r = await shellCall({ ...args, timeout_sec: 30 });
    assert.ok(!/build pod/.test(r.text), r.text);
  }
  assert.equal(kube.created.length, before, "no build pod");
  assert.ok(kube.resized > 0, "the heavy ones were raised in place");
});

test("an agent workspace's heavy command waits for an agent build slot by its place in line, then runs in a pod of the agent build share's priority", async () => {
  const agent = await createWorkspace(db, { repo: "open-app", baseSha: "a".repeat(40), envId: "pods", owner: "agent:alice" });
  await moveWorkspace(db, agent, ["requested"], "ready", { pod: "ws-1", pvc: "ws-1", node: "node-a" });
  // Its call numbers stay clear of the other workspace's call files in the shared scratch tree.
  await db.run(db.k.updateTable("workspaces").set({ next_call: 5000 }).where("id", "=", agent));
  await db.run(db.k.insertInto("settings").values({ key: "agent_build_slots", value: "1" }));
  // Another agent's build holds the one slot.
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("agent_build_slots").values({ workspace_id: 9999, n: 1, env_id: "pods", login: "bob", state: "granted", created_at: at, granted_at: at, seen_at: at }));
  writeFileSync(join(root, "src/test.sh"), "echo agent build\n");
  const session = new WorkspaceSession(db, api, agent);
  const call = async (tool: string, args: unknown) => await session.call(tool, args, Number((await db.get(db.k.insertInto("workspace_calls")
    .values({ workspace_id: agent, tool, args: JSON.stringify(args), state: "queued", created_at: new Date().toISOString() }).returning("id")))!.id));
  kube.pendingReads = 0;
  const before = kube.created.length;

  const started = await call("shell", { command: "sh ./test.sh", background: true });
  assert.ok(!started.isError, started.text);
  const { id } = JSON.parse(started.text) as { id: number };
  const waiting = await call("shell_status", { id, wait_sec: 0 });
  assert.match(waiting.text, /^waiting for an agent build slot: 1st in line; 1 of 1 in use \(bob 1\); the command has not started/, waiting.text);
  assert.equal(kube.created.length, before, "no pod while it has no slot");

  // The other build ends: the command gets the slot, its pod, and runs to its end.
  await db.run(db.k.deleteFrom("agent_build_slots").where("workspace_id", "=", 9999));
  let st = await call("shell_status", { id, wait_sec: 5 });
  for (let i = 0; i < 15 && !/^exited/.test(st.text); i++) st = await call("shell_status", { id, wait_sec: 2 });
  assert.match(st.text, /^exited 0 after .*\nagent build/, st.text);

  const pod = kube.created.at(-1)!;
  assert.equal(pod.spec.priorityClassName, "craft-session-build");
  assert.equal(pod.metadata.labels["craft.build/agent-build"], "alice");
  assert.notEqual(kube.created[0]!.spec.priorityClassName, "craft-session-build", "another workspace's build pod keeps the workspace's priority");
  assert.deepEqual(await db.all(db.k.selectFrom("agent_build_slots").select("id")), [], "the slot went back when the command ended");
});
