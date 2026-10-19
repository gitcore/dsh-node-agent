/** Resolve only real, uniquely identified registered workspaces. Never create or silently select another cwd. */
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { PluginConfig } from "../protocol.js";
import type { Logger } from "../services/log-buffer.js";

export interface WorkspaceLike {
  id: unknown; title: string; path: string;
  attachSession(sessionId: unknown): Promise<void>;
}
export interface WorkspaceRegistryLike { get(id: unknown): WorkspaceLike | undefined; list(): WorkspaceLike[]; }
export interface WorkspaceTarget { path: string; attach(sessionId: string): Promise<void>; }
export function withinRoots(path: string, roots: readonly string[]): boolean {
  return roots.length === 0 || roots.some(root => {
    const rel = relative(resolve(root), resolve(path));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}
export async function allowedWorkspace(workspace: WorkspaceLike, config: PluginConfig): Promise<boolean> {
  const path = await realpath(workspace.path);
  if (!(await stat(path)).isDirectory()) throw new Error("workspace-directory-missing");
  const roots = await Promise.all(config.workspaceRoots.map(root => realpath(root)));
  return withinRoots(path, roots);
}
export async function resolveWorkspace(ctx: Context, config: PluginConfig, hint: unknown, _log: Logger): Promise<WorkspaceTarget> {
  const value = hint === undefined ? config.workspace : hint;
  if (typeof value !== "string" || !value.trim()) throw new Error("workspace-default-required");
  const registry = ctx.get("workspaceRegistry") as WorkspaceRegistryLike | undefined;
  if (!registry) throw new Error("workspace-registry-unavailable");
  const canonical = isAbsolute(value) ? await realpath(value).catch(() => undefined) : undefined;
  const registered = await Promise.all(registry.list().map(async workspace => ({ workspace,
    canonical: canonical === undefined ? undefined : await realpath(workspace.path).catch(() => undefined) })));
  const matches = registered.filter(w => w.workspace.id === value || w.workspace.title === value
    || (canonical !== undefined && w.canonical === canonical)).map(w => w.workspace);
  if (!matches.length) throw new Error("workspace-not-found");
  if (matches.length !== 1) throw new Error("workspace-ambiguous");
  const workspace = matches[0]!;
  if (!await allowedWorkspace(workspace, config)) throw new Error("workspace-outside-allowed-roots");
  return { path: await realpath(workspace.path), attach: id => workspace.attachSession(id) };
}
