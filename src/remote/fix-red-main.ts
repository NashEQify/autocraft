// Each user's "Fix red main" opt-in for their Task Runners (runners user settings, `fix_red_main` and `fix_red_main_repos`): the runners
// take the main-fix step's calls (src/mainfix) on the chosen repos, or on every repo when none is chosen, also under Manual only and
// whatever their My repos and tasks, and nothing else through it. A repo still needs Fix red main approved (src/mainfix/approval.ts),
// and the user write permission there. The approver's runners take the repo's calls first; an opted-in runner takes them while none of
// the approver's is ready with room (started.ts approvedFix; the lease's side is fixRedMainAllows in src/data/runners/cross.ts). The
// approver counts as opted in on the repos they approved. No row means off.
import type { Db } from "../db/index.ts";
import { loadUserSettings, saveUserSettings, type UserSettings } from "../data/runners/index.ts";

/** The opt-in as the settings reply shows it: `repos` empty means every repo. */
export type FixRedMain = { on: boolean; repos: string[] };

const of = (s: UserSettings): FixRedMain => ({ on: s.fixRedMain, repos: s.fixRedMainRepos });

export async function userFixRedMain(db: Db, login: string): Promise<FixRedMain> {
  return of((await loadUserSettings(db, [login])).get(login.toLowerCase())!);
}

/** Whether the settings' opt-in covers every one of `repos` (at least one). Pure. */
export const fixRedMainCovers = (s: Pick<UserSettings, "fixRedMain" | "fixRedMainRepos">, repos: readonly string[]): boolean =>
  s.fixRedMain && repos.length > 0 && (!s.fixRedMainRepos.length || repos.every((r) => s.fixRedMainRepos.includes(r)));

/** A value from a request body, checked: a boolean; throws with the reason otherwise. */
export function parseFixRedMain(raw: unknown): boolean {
  if (typeof raw !== "boolean") throw new Error("fixRedMain must be true or false");
  return raw;
}

/** Stores the user's switch and repos (checked with parseRepos); a change is audited. */
export async function setUserFixRedMain(db: Db, login: string, patch: { on?: boolean; repos?: string[] }): Promise<FixRedMain> {
  return of(await saveUserSettings(db, login, { fixRedMain: patch.on, fixRedMainRepos: patch.repos }, login));
}
