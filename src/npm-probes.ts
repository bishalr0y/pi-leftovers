import { posix } from "node:path";
import type { ProbeDefinition } from "./probes.ts";

const npmFlags = [
  "--global", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
  "--no-update-notifier", "--logs-max=0", "--loglevel=silent",
  // npm rejects loading the same config path twice. The relative path is
  // resolved in the runner's fresh, private cwd, where no config exists.
  "--userconfig=/dev/null", "--globalconfig=./.pi-leftovers-global-npmrc",
];

function localPath(path: string): boolean {
  return /^\/(?:[A-Za-z0-9._@+ -]+\/)*[A-Za-z0-9._@+ -]+$/.test(path) && posix.normalize(path) === path;
}

function packageName(name: string): boolean {
  return name.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name);
}

/** Fixed npm inventory operations; no installation, removal, or inventory interpretation. */
export function npmProbeDefinitions(approvedPrefixes: readonly string[] = []): readonly ProbeDefinition[] {
  const approved = new Set(approvedPrefixes.filter(localPath));
  function prefixArgs(values: readonly string[]): readonly string[] | undefined {
    if (!values.length) return [];
    return values.length === 1 && approved.has(values[0]) ? [`--prefix=${values[0]}`] : undefined;
  }
  const common = { program: "npm", helpers: ["node"], offline: true };
  const listArgs = ["ls", "--depth=0", "--json"];
  function jsonObject(stdout: string): boolean {
    const value: unknown = JSON.parse(stdout);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  return [
    {
      ...common, id: "npm.root", validateOutput: (stdout) => localPath(stdout.trim()),
      args(parameters) {
        const prefix = prefixArgs(parameters);
        return prefix && [...npmFlags, ...prefix, "root"];
      },
    },
    {
      ...common, id: "npm.list", validateOutput: jsonObject,
      args(parameters) {
        const prefix = prefixArgs(parameters);
        return prefix && [...npmFlags, ...prefix, ...listArgs];
      },
    },
    {
      ...common, id: "npm.package", validateOutput: jsonObject,
      args([name, ...parameters]) {
        if (name === undefined || !packageName(name)) return undefined;
        const prefix = prefixArgs(parameters);
        return prefix && [...npmFlags, ...prefix, ...listArgs, "--", name];
      },
    },
  ];
}
