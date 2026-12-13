import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerLeftovers } from "./command.ts";

export default function piLeftovers(pi: ExtensionAPI): void {
  registerLeftovers(pi);
}
