import type { InstallEvidence, ParsedCommand } from "./contracts.ts";
import { parseNpmSpec } from "./npm-spec.ts";

const installVerbs = new Set(["install", "i", "add"]);
// These boolean flags do not change whether/where npm installs the named items.
// Do not guess how an unknown option consumes its next argument.
const supportedFlags = new Set([
  "--ignore-scripts", "--no-audit", "--no-fund", "--offline", "--prefer-offline", "--yes", "-y", "--no-progress",
]);

/** Recognize explicit global registry installs without consulting npm or the filesystem. */
export function detectNpm(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, call, context, uncertainty } = command;
  if (argv[0] !== "npm" || call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0)
    || uncertainty.includes("expansion") || uncertainty.includes("scope")
    || Object.keys(context.scopeOverrides).some((key) => /^npm_config_/i.test(key) || ["HOME", "PREFIX", "DESTDIR"].includes(key))) {
    return [];
  }

  let options = true;
  let global = false;
  const positional: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const isGlobal = flag === "-g" || flag === "--global";
      if (!isGlobal && !supportedFlags.has(flag)) return [];
      let value = equals === -1 ? undefined : arg.slice(equals + 1);
      if (value === undefined && (argv[i + 1] === "true" || argv[i + 1] === "false")) value = argv[++i];
      // In particular, do not let a later positive flag override an observed
      // false or ambiguous value and make a conflicting invocation actionable.
      if (value !== undefined && value !== "true") return [];
      if (isGlobal) global = true;
    } else positional.push(arg);
  }

  if (!global || positional.length < 2 || !installVerbs.has(positional[0])) return [];
  const installs: InstallEvidence[] = [];
  for (const spec of positional.slice(1)) {
    const parsed = parseNpmSpec(spec);
    if (!parsed) return [];
    installs.push({
      manager: "npm", command, requestedName: parsed.name, normalizedName: parsed.name,
      ...(parsed.version === undefined ? {} : { requestedVersion: parsed.version }),
      // The historical cwd and `-g` do not identify the machine's npm prefix.
      identity: null,
      uncertainty,
      manualOnly: context.sudo || uncertainty.length > 0,
    });
  }
  return installs;
}
