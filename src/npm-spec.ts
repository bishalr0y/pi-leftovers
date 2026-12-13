const registryName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const tag = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const versionPart = /^(?:[~^]|[<>]=?|=)?v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Conservative npm registry-name allowlist, also used for inventory parameters. */
export function isNpmPackageName(name: string): boolean {
  return name.length <= 214 && name !== "node_modules" && name !== "favicon.ico" && registryName.test(name);
}

/** Parse only named registry specs; never resolve aliases, URLs, paths, or tags. */
export function parseNpmSpec(spec: string): { name: string; version?: string } | undefined {
  const separator = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  const name = separator === -1 ? spec : spec.slice(0, separator);
  if (!isNpmPackageName(name)) return undefined;
  if (separator === -1) return { name };
  const version = spec.slice(separator + 1);
  if (!version || version.length > 256) return undefined;
  if (tag.test(version) || version.split(/ +/).every((part) => versionPart.test(part))) return { name, version };
  return undefined;
}
