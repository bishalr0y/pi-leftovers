import { randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, readdir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import type { FilesystemIdentity, FilesystemRemovalPlan, FilesystemTargetKind } from "./contracts.ts";

const maxEntries = 250_000;
const maxDepth = 128;
const leafName = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,254}$/;

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function kindOf(stats: BigIntStats): FilesystemTargetKind | undefined {
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  return undefined;
}

function identity(stats: BigIntStats): FilesystemIdentity | undefined {
  const kind = kindOf(stats);
  if (!kind || stats.isSymbolicLink()) return undefined;
  return {
    kind,
    device: stats.dev.toString(),
    inode: stats.ino.toString(),
    mode: Number(stats.mode),
    uid: Number(stats.uid),
    links: stats.nlink.toString(),
    size: stats.size.toString(),
    ctimeNs: stats.ctimeNs.toString(),
  };
}

function sameIdentity(a: FilesystemIdentity, b: FilesystemIdentity): boolean {
  return a.kind === b.kind && a.device === b.device && a.inode === b.inode && a.mode === b.mode && a.uid === b.uid
    && a.links === b.links && a.size === b.size && a.ctimeNs === b.ctimeNs;
}

function sameObject(a: FilesystemIdentity, b: FilesystemIdentity): boolean {
  return a.kind === b.kind && a.device === b.device && a.inode === b.inode && a.uid === b.uid;
}

function sameRoot(a: FilesystemIdentity, b: FilesystemIdentity): boolean {
  return sameObject(a, b) && a.mode === b.mode;
}

function validLeaf(value: string): boolean {
  return leafName.test(value) && value !== "." && value !== ".." && !value.includes(sep) && !value.includes("\\")
    && !/[?*\[\]{}]/.test(value);
}

function safeRootPath(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path && path !== parse(path).root
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path);
}

async function noSymlinkAncestors(path: string): Promise<boolean> {
  const root = parse(path).root;
  const relative = path.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (const part of relative) {
    current = join(current, part);
    const stats = await lstat(current, { bigint: true });
    if (stats.isSymbolicLink()) return false;
  }
  return true;
}

async function readIdentity(path: string): Promise<FilesystemIdentity | undefined> {
  try { return identity(await lstat(path, { bigint: true })); }
  catch { return undefined; }
}

function privateOwnedRoot(value: FilesystemIdentity): boolean {
  const uid = process.getuid?.();
  return value.kind === "directory" && (uid === undefined || value.uid === uid)
    && (value.mode & 0o022) === 0 && (value.mode & 0o200) !== 0;
}

/**
 * Inspect one literal direct child of a private, manager-dedicated root.
 * This is read-only and intended for manager inventory code; it does not authorize removal by itself.
 */
export async function inspectFilesystemRemovalTarget(root: string, relativePath: string, kind: FilesystemTargetKind): Promise<{
  readonly rootIdentity: FilesystemIdentity;
  readonly target: { readonly relativePath: string; readonly kind: FilesystemTargetKind; readonly identity: FilesystemIdentity };
} | undefined> {
  if (!safeRootPath(root) || !validLeaf(relativePath)) return undefined;
  try {
    if (await realpath(root) !== root || !await noSymlinkAncestors(root)) return undefined;
    const rootIdentity = await readIdentity(root);
    if (!rootIdentity || !privateOwnedRoot(rootIdentity)) return undefined;
    const path = join(root, relativePath);
    if (dirname(path) !== root || await realpath(path) !== path) return undefined;
    const targetIdentity = await readIdentity(path);
    if (!targetIdentity || targetIdentity.kind !== kind || targetIdentity.device !== rootIdentity.device) return undefined;
    if (kind === "file" && targetIdentity.links !== "1") return undefined;
    return { rootIdentity, target: { relativePath, kind, identity: targetIdentity } };
  } catch { return undefined; }
}

export function sameFilesystemPlan(a: FilesystemRemovalPlan, b: FilesystemRemovalPlan): boolean {
  if (a.root !== b.root || !sameIdentity(a.rootIdentity, b.rootIdentity) || a.targets.length !== b.targets.length) return false;
  return a.targets.every((target, index) => {
    const other = b.targets[index];
    return other !== undefined && target.relativePath === other.relativePath && target.kind === other.kind
      && sameIdentity(target.identity, other.identity);
  });
}

export function validFilesystemPlanShape(plan: FilesystemRemovalPlan): boolean {
  if (!safeRootPath(plan.root) || plan.targets.length !== 1 || !privateOwnedRoot(plan.rootIdentity)) return false;
  const [target] = plan.targets;
  return target !== undefined && validLeaf(target.relativePath) && target.kind === target.identity.kind
    && target.identity.device === plan.rootIdentity.device && (target.kind !== "file" || target.identity.links === "1");
}

type Scanned = { readonly path: string; readonly identity: FilesystemIdentity; readonly children?: readonly Scanned[] };

async function scanTree(path: string, rootDevice: string, depth: number, budget: { count: number }, signal?: AbortSignal): Promise<Scanned> {
  signal?.throwIfAborted();
  if (depth > maxDepth || ++budget.count > maxEntries) throw new Error("unsafe filesystem target");
  const current = await readIdentity(path);
  if (!current || current.device !== rootDevice || (current.kind === "file" && current.links !== "1")) throw new Error("unsafe filesystem target");
  if (current.kind === "file") return { path, identity: current };
  const entries = await readdir(path, { withFileTypes: true });
  const children: Scanned[] = [];
  for (const entry of entries) {
    if (entry.name === "." || entry.name === ".." || entry.isSymbolicLink()) throw new Error("unsafe filesystem target");
    children.push(await scanTree(join(path, entry.name), rootDevice, depth + 1, budget, signal));
  }
  return { path, identity: current, children };
}

async function removeScanned(node: Scanned, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const current = await readIdentity(node.path);
  if (!current || !sameIdentity(current, node.identity)) throw new Error("filesystem target changed");
  if (node.identity.kind === "file") { await unlink(node.path); return; }
  for (const child of node.children ?? []) await removeScanned(child, signal);
  const after = await readIdentity(node.path);
  if (!after || !sameObject(after, node.identity)) throw new Error("filesystem directory changed");
  await rmdir(node.path);
}

export type FilesystemRemovalResult = { readonly status: "ok"; readonly identity: FilesystemIdentity }
  | { readonly status: "unknown"; readonly reason: "unsafe" | "cancelled" | "failed" };

/** Called only by the consent-gated central executor after fresh manager revalidation. */
export async function removeVerifiedFilesystemTarget(plan: FilesystemRemovalPlan, signal?: AbortSignal): Promise<FilesystemRemovalResult> {
  if (!validFilesystemPlanShape(plan)) return { status: "unknown", reason: "unsafe" };
  const [expected] = plan.targets;
  const original = join(plan.root, expected.relativePath);
  const quarantine = join(plan.root, `.pi-leftovers-${randomBytes(16).toString("hex")}`);
  let moved = false;
  try {
    signal?.throwIfAborted();
    const inspected = await inspectFilesystemRemovalTarget(plan.root, expected.relativePath, expected.kind);
    if (!inspected || !sameRoot(inspected.rootIdentity, plan.rootIdentity)
      || !sameIdentity(inspected.target.identity, expected.identity)) return { status: "unknown", reason: "unsafe" };
    try { await lstat(quarantine); return { status: "unknown", reason: "unsafe" }; }
    catch (error) { if (errno(error) !== "ENOENT") return { status: "unknown", reason: "unsafe" }; }
    await rename(original, quarantine);
    moved = true;
    const isolated = await readIdentity(quarantine);
    if (!isolated || !sameObject(isolated, expected.identity)) throw new Error("filesystem target changed during isolation");
    const tree = await scanTree(quarantine, plan.rootIdentity.device, 0, { count: 0 }, signal);
    if (!sameObject(tree.identity, expected.identity)) throw new Error("filesystem target changed during scan");
    await removeScanned(tree, signal);
    moved = false;
    return { status: "ok", identity: expected.identity };
  } catch (error) {
    if (moved) {
      try {
        await lstat(original);
      } catch (missing) {
        if (errno(missing) === "ENOENT") await rename(quarantine, original).catch(() => {});
      }
    }
    return { status: "unknown", reason: signal?.aborted ? "cancelled" : "failed" };
  }
}
