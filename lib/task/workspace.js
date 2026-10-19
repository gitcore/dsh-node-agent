/** Resolve only real, uniquely identified registered workspaces. Never create or silently select another cwd. */
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
export function withinRoots(path, roots) {
    return roots.length === 0 || roots.some(root => {
        const rel = relative(resolve(root), resolve(path));
        return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
}
export async function allowedWorkspace(workspace, config) {
    const path = await realpath(workspace.path);
    if (!(await stat(path)).isDirectory())
        throw new Error("workspace-directory-missing");
    const roots = await Promise.all(config.workspaceRoots.map(root => realpath(root)));
    return withinRoots(path, roots);
}
export async function resolveWorkspace(ctx, config, hint, _log) {
    const value = hint === undefined ? config.workspace : hint;
    if (typeof value !== "string" || !value.trim())
        throw new Error("workspace-default-required");
    const registry = ctx.get("workspaceRegistry");
    if (!registry)
        throw new Error("workspace-registry-unavailable");
    const canonical = isAbsolute(value) ? await realpath(value).catch(() => undefined) : undefined;
    const registered = await Promise.all(registry.list().map(async (workspace) => ({ workspace,
        canonical: canonical === undefined ? undefined : await realpath(workspace.path).catch(() => undefined) })));
    const matches = registered.filter(w => w.workspace.id === value || w.workspace.title === value
        || (canonical !== undefined && w.canonical === canonical)).map(w => w.workspace);
    if (!matches.length)
        throw new Error("workspace-not-found");
    if (matches.length !== 1)
        throw new Error("workspace-ambiguous");
    const workspace = matches[0];
    if (!await allowedWorkspace(workspace, config))
        throw new Error("workspace-outside-allowed-roots");
    return { path: await realpath(workspace.path), attach: id => workspace.attachSession(id) };
}
