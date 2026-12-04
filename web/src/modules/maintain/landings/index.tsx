// Landings: when the queued PRs land. Each repo's merge train, grouped by car, with who queued each PR and filters for one's own PRs,
// one repo or words in the title.
import type { FeatureModule } from "../../../registry/types";
import { lazyView } from "../../../registry/lazyView";
import { t } from "../../../../../src/i18n/index.ts";

const LandingsView = lazyView(() => import("../core/PagesV2"), "LandingsV2View");

export const maintainLandingsModule: FeatureModule = {
  id: "maintain-landings",
  permission: "viewer",
  routes: [{ path: "landings", scoped: true, view: { id: "maintain-landings", title: t("Landings"), phone: LandingsView, panels: [{ id: "main", title: t("Landings"), component: LandingsView, defaultSize: 100 }] } }],
};
