// Whether a PR's green CI still holds on the default branch as it is now: the commits the default branch gained since the base the CI ran on
// touch none of the PR's units and none of the shared build files. A unit is a Cargo workspace crate (with the crates it depends on directly
// and those that depend on it directly) or, outside any crate, a top-level directory. Read from git in the shared repository cache: one fetch
// of the default branch per merge run (and after each merge it makes), the rest local and cached by commit.
import { exec, fixupDir, Git } from "../fixup/git.ts";
import { joinPath } from "../core/cargo-manifest.ts";
import { parseToml, type TomlTable } from "../core/toml.ts";
import { BASE_NAME } from "../core/rules.ts";
import { SHARED_NAME } from "../sandbox/command.ts";
import { ownerOf } from "../owners.ts";

/** Root files every unit builds or is checked with. */
const SHARED_ROOT_FILES = new Set([
  "Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml", "rustfmt.toml", ".rustfmt.toml", "clippy.toml", ".clippy.toml", "deny.toml",
  "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "package-lock.json", "yarn.lock", "bun.lockb", "tsconfig.json", "deno.json",
  "go.mod", "go.sum", "pyproject.toml", "uv.lock", "requirements.txt", "Makefile", "justfile", "Justfile", "CMakeLists.txt",
  "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.properties", "flake.nix", "flake.lock", ".gitmodules",
]);
const SHARED_DIRS = [".cargo/", ".github/"];

/** A path every unit's CI depends on: the root build configuration, the Cargo config or the workflows. */
export const sharedBuildFile = (path: string): boolean => SHARED_ROOT_FILES.has(path) || SHARED_DIRS.some((d) => path.startsWith(d));

/** The crate directories of a Cargo workspace ("" for a package at the root) and each crate's path dependencies inside the repository. */
export type Workspace = { dirs: string[]; deps: Map<string, Set<string>> };

/**
 * The unit of a path: the deepest crate directory holding it (a package at the root holds every path no other crate does), else its
 * top-level directory; files at the root share the unit "".
 */
export function unitOf(path: string, ws: Workspace | null): string {
  let best: string | null = null;
  for (const d of ws?.dirs ?? []) if ((d === "" || path.startsWith(`${d}/`)) && (best === null || d.length > best.length)) best = d;
  if (best !== null) return best;
  const slash = path.indexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

export type Freshness = { fresh: true } | { fresh: false; why: string };

const cargoManifest = (path: string): boolean => path === "Cargo.lock" || path === "Cargo.toml" || path.endsWith("/Cargo.toml");

/**
 * The rule on the paths the PR changes (`pr`, from the base its CI ran on) and the paths the default branch changed since that base (`main`).
 * A PR that changes a shared build file reaches every unit, so any change of the default branch counts against it. The default branch's
 * dependency versions (Cargo.lock, or the root Cargo.toml when `rootDepsOnly` says only its `[workspace.dependencies]` versions changed)
 * count only against a PR that changes a Cargo manifest or the lock file itself: every main commit touches the lock, and a PR that leaves
 * them alone merges onto the new versions as main's own CI tested them.
 */
export function freshness(pr: readonly string[], main: readonly string[], ws: Workspace | null, rootDepsOnly = false): Freshness {
  if (!main.length) return { fresh: true };
  const versions = (p: string): boolean => p === "Cargo.lock" || (rootDepsOnly && p === "Cargo.toml");
  const shared = main.find((p) => sharedBuildFile(p) && !versions(p));
  if (shared) return { fresh: false, why: `the default branch changed ${shared}, which every part of the repo builds with` };
  const bumped = main.find(versions);
  const manifest = bumped ? pr.find(cargoManifest) : undefined;
  if (bumped && manifest) return { fresh: false, why: `the default branch changed the dependency versions in ${bumped}, and the PR changes ${manifest}` };
  const own = pr.find(sharedBuildFile);
  if (own) return { fresh: false, why: `the PR changes ${own}, which every part of the repo builds with, and the default branch moved` };
  const units = new Set(pr.map((p) => unitOf(p, ws)));
  const reach = new Set(units);
  if (ws) {
    for (const u of units) for (const d of ws.deps.get(u) ?? []) reach.add(d);
    for (const [crate, deps] of ws.deps) if ([...deps].some((d) => units.has(d))) reach.add(crate);
  }
  const hit = main.find((p) => !versions(p) && reach.has(unitOf(p, ws)));
  if (!hit) return { fresh: true };
  const u = unitOf(hit, ws);
  const where = u === "" ? (ws?.dirs.includes("") ? "the root crate" : "the repo's root files") : units.has(u) ? u : `${u}, which a crate the PR changes depends on or is used by`;
  return { fresh: false, why: `the default branch changed ${where} (${hit})` };
}

const isTable = (v: unknown): v is TomlTable => !!v && typeof v === "object" && !Array.isArray(v);
const DEP_TABLES = ["dependencies", "dev-dependencies", "build-dependencies"];

/** The directories a manifest in `dir` names as path dependencies, directly or through the root's `[workspace.dependencies]`. */
export function pathDeps(toml: string, dir: string, rootDeps: Map<string, string>): string[] {
  const r = parseToml(toml);
  if (!r.ok) return [];
  const tables: TomlTable[] = DEP_TABLES.map((k) => r.data[k]).filter(isTable);
  const target = r.data["target"];
  if (isTable(target)) for (const t of Object.values(target)) if (isTable(t)) tables.push(...DEP_TABLES.map((k) => t[k]).filter(isTable));
  const out = new Set<string>();
  for (const t of tables) {
    for (const [name, v] of Object.entries(t)) {
      if (!isTable(v)) continue;
      const p = typeof v["path"] === "string" ? joinPath(dir, v["path"]) : v["workspace"] === true ? rootDeps.get(typeof v["package"] === "string" ? v["package"] : name) ?? rootDeps.get(name) ?? null : null;
      if (p !== null && p !== dir) out.add(p);
    }
  }
  return [...out];
}

/** The root manifest's `[workspace.dependencies]` that are paths: dependency name → directory. */
function workspacePathDeps(toml: string): Map<string, string> {
  const out = new Map<string, string>();
  const r = parseToml(toml);
  const deps = r.ok && isTable(r.data["workspace"]) ? (r.data["workspace"] as TomlTable)["dependencies"] : undefined;
  if (isTable(deps)) for (const [name, v] of Object.entries(deps)) if (isTable(v) && typeof v["path"] === "string") { const p = joinPath("", v["path"]); if (p !== null) out.set(name, p); }
  return out;
}

/** The root manifest with the versions of its `[workspace.dependencies]` left out, as text to compare; null when it does not parse. */
function withoutVersions(toml: string): string | null {
  const r = parseToml(toml);
  if (!r.ok) return null;
  const ws = isTable(r.data["workspace"]) ? (r.data["workspace"] as TomlTable) : null;
  const deps = ws && isTable(ws["dependencies"]) ? (ws["dependencies"] as TomlTable) : null;
  if (ws && deps) {
    const kept: TomlTable = {};
    for (const [name, v] of Object.entries(deps)) {
      if (typeof v === "string") kept[name] = "";
      else if (isTable(v)) { const { version: _v, ...rest } = v; kept[name] = rest; }
      else kept[name] = v;
    }
    r.data["workspace"] = { ...ws, dependencies: kept };
  }
  return JSON.stringify(r.data);
}

/** The root Cargo.toml differs between two commits only in the versions of its `[workspace.dependencies]`. */
async function rootVersionsOnly(git: Git, from: string, to: string): Promise<boolean> {
  const read = (sha: string) => git.must(["cat-file", "blob", `${sha}:Cargo.toml`]).then(withoutVersions, () => null);
  const [a, b] = await Promise.all([read(from), read(to)]);
  return a !== null && a === b;
}

/** Most manifests read for one workspace: past it the crates beyond are left out, and their paths fall to their top-level directory. */
const MAX_MANIFESTS = 400;
/** Entries each cache keeps before it starts again. */
const CACHE_MAX = 500;
const put = <V>(m: Map<string, V>, k: string, v: V): V => { if (m.size >= CACHE_MAX) m.clear(); m.set(k, v); return v; };
const blobs = new Map<string, string>();
const workspaces = new Map<string, Workspace | null>();
const changes = new Map<string, string[]>();

/** The Cargo workspace at commit `sha`, or null when it has no Cargo.toml at the root. Manifests are read once per blob. */
export async function workspaceAt(git: Git, sha: string): Promise<Workspace | null> {
  const key = `${git.dir}@${sha}`;
  if (workspaces.has(key)) return workspaces.get(key)!;
  const list = await git.must(["ls-tree", "-r", "-z", sha]);
  const manifests: { dir: string; blob: string }[] = [];
  for (const row of list.split("\0")) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(row);
    if (!m || (m[2] !== "Cargo.toml" && !m[2]!.endsWith("/Cargo.toml"))) continue;
    manifests.push({ dir: m[2] === "Cargo.toml" ? "" : m[2]!.slice(0, -"/Cargo.toml".length), blob: m[1]! });
  }
  const root = manifests.find((m) => m.dir === "");
  if (!root) return put(workspaces, key, null);
  const text = async (blob: string): Promise<string> => blobs.get(blob) ?? put(blobs, blob, await git.must(["cat-file", "blob", blob]));
  const rootText = await text(root.blob);
  const rootDeps = workspacePathDeps(rootText);
  const rootIsPackage = (() => { const r = parseToml(rootText); return r.ok && isTable(r.data["package"]); })();
  const dirs: string[] = [];
  const deps = new Map<string, Set<string>>();
  for (const m of manifests.slice(0, MAX_MANIFESTS)) {
    if (m.dir === "" && !rootIsPackage) continue;
    dirs.push(m.dir);
    const d = pathDeps(m.dir === "" ? rootText : await text(m.blob), m.dir, rootDeps);
    if (d.length) deps.set(m.dir, new Set(d));
  }
  return put(workspaces, key, { dirs, deps });
}

/** The paths changed between two commits (both sides of a rename), cached by the pair. */
async function pathsBetween(git: Git, from: string, to: string): Promise<string[]> {
  const key = `${git.dir}@${from}..${to}`;
  return changes.get(key) ?? put(changes, key, [...new Set((await git.rawChanges(from, to)).map((r) => r[3]!))]);
}

/**
 * The rule for PR head `head` against the default branch at `mainTip`, both in the cache. The base its CI ran on is taken as the merge base
 * of the two: GitHub tests a PR's head merged with its base branch as it was when the run started, which holds that merge base, so the
 * default branch's changes since it are all the changes since the tested base or more.
 */
export async function freshnessAt(git: Git, head: string, mainTip: string): Promise<Freshness> {
  const base = (await git.must(["merge-base", head, mainTip])).trim();
  if (base === mainTip) return { fresh: true };
  const [main, pr] = await Promise.all([pathsBetween(git, base, mainTip), pathsBetween(git, base, head)]);
  const [atMain, atHead] = await Promise.all([workspaceAt(git, mainTip), workspaceAt(git, head)]);
  // A crate the PR adds, or one the default branch added, is a unit on either side.
  const ws = atMain || atHead ? { dirs: [...new Set([...(atMain?.dirs ?? []), ...(atHead?.dirs ?? [])])], deps: new Map([...(atHead?.deps ?? []), ...(atMain?.deps ?? [])]) } : null;
  const depsOnly = main.includes("Cargo.toml") && await rootVersionsOnly(git, base, mainTip);
  return freshness(pr, main, ws, depsOnly);
}

/**
 * The rule's answer for a PR at `head`, or why it could not be read. `merged`: the merges the run made so far, so the default branch is
 * fetched again after each.
 */
export type FreshnessRead = (repo: string, number: number, head: string, branch: string, merged: number) => Promise<Freshness | { unknown: string }>;

/** Reads the rule from git: the default branch fetched once per run and merge count, the PR's head fetched when the cache lacks it. */
export function gitFreshness(root = fixupDir()): FreshnessRead {
  const tips = new Map<string, Promise<string>>();
  return async (repo, number, head, branch, merged) => {
    if (!SHARED_NAME.test(repo) || !BASE_NAME.test(branch) || !/^[0-9a-f]{40}$/.test(head)) return { unknown: "unusable repository, branch or commit name" };
    const git = new Git(exec, root, repo);
    const key = `${repo}:${branch}:${merged}`;
    try {
      const org = ownerOf(repo);
      if (!tips.has(key)) tips.set(key, git.fetchBase(org, repo, branch));
      const mainTip = await tips.get(key)!;
      if (!await git.fetchCommit(org, repo, head)) {
        await git.fetchPr(org, repo, number).catch(() => null);
        if (!await git.fetchCommit(org, repo, head)) return { unknown: `commit ${head.slice(0, 7)} could not be fetched` };
      }
      return await freshnessAt(git, head, mainTip);
    } catch (e) {
      tips.delete(key);
      return { unknown: String((e as Error)?.message ?? e).slice(0, 300) };
    }
  };
}
