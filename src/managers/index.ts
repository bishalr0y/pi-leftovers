// Static manager registry. Add exactly one import and one entry per adapter,
// both sorted by id, so parallel adapter PRs only touch adjacent lines.
// See docs/adding-a-manager.md.
import { aptAdapter } from "./apt.ts";
import { brewAdapter } from "./brew.ts";
import { cargoAdapter } from "./cargo.ts";
import { dockerAdapter } from "./docker.ts";
import { goAdapter } from "./go.ts";
import { npmAdapter } from "./npm.ts";
import { pipAdapter } from "./pip.ts";
import { pipxAdapter } from "./pipx.ts";
import { playwrightAdapter } from "./playwright.ts";
import { shellInstallerAdapter } from "./shell-installer.ts";
import { uvAdapter } from "./uv.ts";
import { uvPipAdapter } from "./uv-pip.ts";
import type { ManagerAdapter } from "./types.ts";

export const managerAdapters: readonly ManagerAdapter[] = [
  aptAdapter,
  brewAdapter,
  cargoAdapter,
  dockerAdapter,
  goAdapter,
  npmAdapter,
  pipAdapter,
  pipxAdapter,
  playwrightAdapter,
  shellInstallerAdapter,
  uvAdapter,
  uvPipAdapter,
];
