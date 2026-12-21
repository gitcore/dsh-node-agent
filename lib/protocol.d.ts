/** Why a task reached a terminal state. */
export type FinishReason = "completed" | "error" | "blocked" | "aborted";
export interface LinkInfo {
    displayName?: string | null;
    version?: string | null;
    content?: string | null;
}
/** ClusterLink v4 endpoint types are immutable route roles; DSH registers this fixed role. */
export declare const DSH_ENDPOINT_TYPE = "dsh";
export interface EndpointHop {
    type: string;
    key: string;
}
/** Ordered hop-array address used on the wire. Text form is only for config/display. */
export type EndpointRoute = EndpointHop[];
/** Validate a v4 EndpointRoute and return its canonical lower-case type spelling. */
export declare function readEndpointRoute(value: unknown): EndpointRoute;
/** The request route must begin at this authenticated endpoint before task state is created. */
export declare function readOwnEndpointRoute(value: unknown, endpointType: string, nodeId: string): EndpointRoute;
export interface ClusterNodeRegistration {
    protocolVersion: 4;
    endpointType: string;
    nodeId: string;
    nodeType: string;
    link: LinkInfo;
}
export interface ClusterNodeSnapshot {
    nodeId: string;
    endpointType: string;
    nodeType: string;
    link: LinkInfo;
    connectionId: string | null;
    registeredAtUtc: string;
    lastHeartbeatUtc: string | null;
    /** Sensitive: the configured node key echoed back. Never log, cache, or use it. */
    key: string | null;
}
/** Official A2A v1 `Message` model (from `@a2a-js/sdk`, wire-compatible with the hub's .NET A2A model). */
export type A2AMessage = import("@a2a-js/sdk").Message;
export interface DshExecutionOptions {
    agentPreset: string;
    provider: string;
    model: string;
    reasoningEffort?: string;
}
/** Strict boundary: explicit selections must be complete; unknown fields never disappear silently. */
export declare function readExecution(value: unknown): DshExecutionOptions;
/** Destination-owned configuration; it never changes official A2A JSON. */
export interface DshA2AConfiguration {
    execution?: DshExecutionOptions;
    workspace?: string;
}
export declare const DSH_A2A_PAYLOAD_TYPES: {
    readonly message: "dsh.a2a.message";
    readonly task: "dsh.a2a.task";
    readonly taskStatusUpdate: "dsh.a2a.task-status-update";
    readonly taskArtifactUpdate: "dsh.a2a.task-artifact-update";
};
/** Common A2A fields with only this destination's optional configuration. */
export interface A2AClusterLinkPayload {
    dsh?: DshA2AConfiguration;
    /** Reserved DSH payload field. Never used as A2A/Chat context or runtime recovery state. */
    sessionId?: string;
    a2a: Record<string, unknown>;
}
/** Validate the wire wrapper before claiming a dispatch or creating execution state. */
export declare function readDshA2APayload(value: unknown): A2AClusterLinkPayload;
export interface ClusterLinkPayloadEnvelope {
    id: string;
    target: EndpointRoute;
    correlationId?: string | null;
    payloadType: string;
    payload: A2AClusterLinkPayload;
    timestampUtc: string;
    deadlineUtc?: string | null;
    write?: boolean;
    cancelOf?: string | null;
}
/** Node-to-Index upstream message; the authenticated connection pins the source. */
export interface ClusterLinkPayloadReport {
    id: string;
    correlationId: string;
    origin: EndpointRoute;
    payloadType: string;
    payload: A2AClusterLinkPayload;
    timestampUtc: string;
    sequence?: number;
    terminal?: boolean;
}
/** One relayed session event with its per-task monotonic forward seq. */
export interface RelayEvent {
    seq: number;
    type: string;
    ts: number;
    payload: unknown;
}
/**
 * session/event types forwarded to the hub as `progress` events. Everything
 * else (assistant/chunk token stream, user/message prompt text, ...) stays
 * local.
 */
export declare const EVENT_WHITELIST: Set<string>;
export declare const DEFAULT_HUB_URL = "http://localhost:5080/cluster-link/hub";
export declare const DEFAULT_DSH_VERSION = "unknown";
/**
 * Fallback config file location when the process env carries no SUNSET_*
 * values (e.g. an externally managed production instance whose env cannot be
 * changed): `$DSH_HOME/dsh-node-agent.json`, or the path in SUNSET_CONFIG_FILE.
 */
export declare const DEFAULT_CONFIG_FILE = "/data/dsh-home/dsh-node-agent.json";
/** JSON shape of the fallback config file (same fields as the env vars). */
export interface PluginConfigFile {
    hubUrl?: string;
    nodeToken?: string;
    nodeId?: string;
    maxConcurrency?: number;
    heartbeatIntervalMs?: number;
    eventBatchMs?: number;
    eventBufferSize?: number;
    logBufferSize?: number;
    workspace?: string;
    workspaceRoots?: string[];
    dshVersion?: string;
}
/** Resolved plugin configuration (SUNSET_* env vars, see requirements-v3 §4). */
export interface PluginConfig {
    /** Private durable native-session mapping; never a wire field. */
    contextBindingsFile: string;
    profileScope?: string;
    hubUrl: string;
    /** Node key (Bearer token). Never log. */
    nodeToken: string;
    /** Admin-configured positive-integer node id, as string. */
    nodeId: string;
    maxConcurrency: number;
    heartbeatIntervalMs: number;
    eventBatchMs: number;
    eventBufferSize: number;
    logBufferSize: number;
    workspace: string;
    /**
     * Allowed workspace root directories (hub-api §8): path hints from the hub
     * are only honored when they resolve inside one of these roots. Empty list
     * means unrestricted (not recommended for exposed deployments).
     */
    workspaceRoots: string[];
    dshVersion: string;
}
export declare function loadConfig(env?: NodeJS.ProcessEnv): PluginConfig;
/** Read and validate the fallback config file; missing/malformed → defaults. */
export declare function readConfigFile(path: string): PluginConfigFile;
export interface ClusterStatusView {
    state: string;
    connected: boolean;
    registered: boolean;
    hubUrl: string;
    nodeId: string;
    dshVersion: string;
    maxConcurrency: number;
    activeTasks: number;
    totalTasks: number;
    failedTasks: number;
    connectedForMs: number;
    connectionId: string | null;
    lastHeartbeatUtc: string | null;
    bufferSize: number;
}
export interface ActiveTaskView {
    taskId: string;
    contextId: string;
    /** A2A task state (submitted/working/input-required/...). */
    status: string;
    source: string;
    startedAt: number;
    elapsedMs: number;
    lastEventType?: string;
}
export interface RecentTaskView {
    taskId: string;
    contextId: string;
    source: string;
    finishReason: string;
    startedAt: number;
    finishedAt: number;
    durationMs: number;
    lastEventType?: string;
    finalResponse?: string;
}
export interface MetricsView {
    connectedForMs: number;
    processedTasks: number;
    failedTasks: number;
    reportsSent: number;
    reportsFailed: number;
    bufferSize: number;
    droppedEvents: number;
}
