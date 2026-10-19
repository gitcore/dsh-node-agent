import type { Context } from "@deepseek-ai/cordis";
import type { PluginConfig } from "../protocol.js";
import type { Logger } from "../services/log-buffer.js";
export interface WorkspaceLike {
    id: unknown;
    title: string;
    path: string;
    attachSession(sessionId: unknown): Promise<void>;
}
export interface WorkspaceRegistryLike {
    get(id: unknown): WorkspaceLike | undefined;
    list(): WorkspaceLike[];
}
export interface WorkspaceTarget {
    path: string;
    attach(sessionId: string): Promise<void>;
}
export declare function withinRoots(path: string, roots: readonly string[]): boolean;
export declare function allowedWorkspace(workspace: WorkspaceLike, config: PluginConfig): Promise<boolean>;
export declare function resolveWorkspace(ctx: Context, config: PluginConfig, hint: unknown, _log: Logger): Promise<WorkspaceTarget>;
