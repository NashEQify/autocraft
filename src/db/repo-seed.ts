import { envVar } from "../env.ts";
import { nowParam } from "./portable.ts";

const CRAFT_REPOS = [
  "photocraft", "pdfcraft", "wordcraft", "filmcraft", "gridcraft", "lightcraft", "cadcraft", "vectorcraft",
  "effectcraft", "designcraft", "deckcraft", "artcraft", "soundcraft", "figcraft", "texturecraft", "materialcraft",
  "stencilcraft", "craft-libs", "craft-launcher", "craft-anything", "craft-i18n", "craft-fonts", "font-preview-service",
  "artcraft-services", "egui", "winit",
];

/** Run in the migration transaction before backfilling repo owners. The existing marker also prevents older builds from reseeding. */
export function repoSeedSql(): string[] {
  const mode = envVar("REPO_SEED") ?? "craft";
  const complete = "INSERT INTO settings (key, value) VALUES ('tracked_seeded', '1') ON CONFLICT (key) DO NOTHING";
  if (mode === "empty") return [complete];
  if (mode !== "craft") throw new Error("AUTOCRAFT_REPO_SEED must be craft or empty");

  return [
    `INSERT INTO tracked_repos (name, added_by, added_at)
      SELECT column1, 'seed', '${nowParam({ seconds: true })}' FROM (VALUES ${CRAFT_REPOS.map((repo) => `('${repo}')`).join(", ")})
      WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = 'tracked_seeded')
        AND NOT EXISTS (SELECT 1 FROM tracked_repos)`,
    complete,
  ];
}
