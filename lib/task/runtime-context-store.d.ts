import type { ModelSelection } from "@deepseek-ai/dsh-agent";
import { type DshExecutionOptions } from "../protocol.js";
export interface RuntimeContextScope {
    hubUrl: string;
    nodeId: string;
    profile: string;
}
export interface RuntimeContextBinding {
    contextId: string;
    nativeSessionId: string | null;
    pendingSessionId: string | null;
    cwd: string;
    workspaceHint?: string;
    workspace?: string;
    execution?: DshExecutionOptions;
    preset: string;
    selection: ModelSelection;
}
declare function atomicWrite(path: string, data: string): void;
export declare class RuntimeContextStore {
    private readonly path;
    private readonly write;
    private state;
    private writeFailure;
    constructor(path: string, scope: RuntimeContextScope, write?: typeof atomicWrite);
    get(contextId: string): RuntimeContextBinding | undefined;
    save(record: RuntimeContextBinding): void;
}
export {};
