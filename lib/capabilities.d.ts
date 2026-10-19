import type { Context } from "@deepseek-ai/cordis";
import type { PluginConfig } from "./protocol.js";
export interface CapabilityDescriptor {
    id: string;
    version: 1;
    state: "ready" | "unconfigured" | "unavailable";
    reasonCode?: string;
    catalog: DshCatalog | Record<string, never>;
}
export interface CapabilityReport {
    schemaVersion: 1;
    revision: number;
    capabilities: CapabilityDescriptor[];
    refreshRequestId?: string;
}
export interface DshCatalog {
    source: "runtime";
    interaction?: {
        kind: "agent.questions";
        version: 1;
        resumeAfterRestart: false;
    };
    workspaces: {
        id: string;
        label: string;
    }[];
    presets: {
        id: string;
        label: string;
        available: boolean;
        reasonCode?: string;
    }[];
    providers: {
        id: string;
        label: string;
    }[];
    models: {
        provider: string;
        id: string;
        label: string;
        reasoning?: {
            efforts: string[];
            defaultEffort?: string;
        };
    }[];
    defaultSelection?: {
        workspace?: string;
        agentPreset: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
    };
}
export declare function buildDshCapabilities(ctx: Context, config: PluginConfig, readWebToken: () => string): Promise<CapabilityDescriptor[]>;
export declare function validateDshCatalog(catalog: DshCatalog): void;
/** One reporter is owned by exactly one authenticated connection generation. */
export declare class CapabilityPublisher {
    private readonly build;
    private readonly invoke;
    private readonly current;
    private acceptedRevision;
    private pending;
    private tail;
    constructor(build: () => Promise<CapabilityDescriptor[]>, invoke: (method: string, argument: unknown) => Promise<unknown>, current: () => boolean);
    get revision(): number;
    private dirty;
    private dirtyOperation;
    refresh(requestId?: string): Promise<void>;
    private enqueue;
    private sendPending;
}
