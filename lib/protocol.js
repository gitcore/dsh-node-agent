/**
 * Real ClusterLinkHub contract types, event whitelist, and plugin
 * configuration. Pure module: no Node-only or cordis imports, so the client
 * half can type-import from here without dragging host code.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
/** ClusterLink v4 endpoint types are immutable route roles; DSH registers this fixed role. */
export const DSH_ENDPOINT_TYPE = "dsh";
const ENDPOINT_TYPE_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/;
const ENDPOINT_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** Validate a v4 EndpointRoute and return its canonical lower-case type spelling. */
export function readEndpointRoute(value) {
    if (!Array.isArray(value) || value.length === 0 || value.length > 8)
        throw new Error("endpoint route must contain 1 to 8 hops");
    return value.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
            throw new Error("endpoint route hop must be an object");
        const hop = entry;
        if (Object.keys(hop).length !== 2 || !Object.hasOwn(hop, "type") || !Object.hasOwn(hop, "key"))
            throw new Error("endpoint route hop requires only type and key");
        if (typeof hop.type !== "string" || typeof hop.key !== "string")
            throw new Error("endpoint route hop fields must be strings");
        const type = hop.type.trim().toLowerCase();
        const key = hop.key.trim();
        if (!ENDPOINT_TYPE_PATTERN.test(type) || !ENDPOINT_KEY_PATTERN.test(key))
            throw new Error("invalid endpoint route hop");
        return { type, key };
    });
}
/** The request route must begin at this authenticated endpoint before task state is created. */
export function readOwnEndpointRoute(value, endpointType, nodeId) {
    const route = readEndpointRoute(value);
    if (route[0].type !== endpointType || route[0].key !== nodeId)
        throw new Error("endpoint route does not start at this node");
    return route;
}
/** Strict boundary: explicit selections must be complete; unknown fields never disappear silently. */
export function readExecution(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("execution must be an object");
    const fields = value;
    if (Object.keys(fields).some(key => !["agentPreset", "provider", "model", "reasoningEffort"].includes(key)))
        throw new Error("execution contains unsupported fields");
    const text = (name) => {
        const entry = fields[name];
        if (typeof entry !== "string" || !entry.length || entry.length > 200 || /[\s\x00-\x1f\x7f-\x9f]/u.test(entry))
            throw new Error(`execution.${name} requires 1–200 characters without whitespace`);
        return entry;
    };
    return {
        agentPreset: text("agentPreset"), provider: text("provider"), model: text("model"),
        ...Object.hasOwn(fields, "reasoningEffort") ? { reasoningEffort: text("reasoningEffort") } : {},
    };
}
export const DSH_A2A_PAYLOAD_TYPES = {
    message: "dsh.a2a.message",
    task: "dsh.a2a.task",
    taskStatusUpdate: "dsh.a2a.task-status-update",
    taskArtifactUpdate: "dsh.a2a.task-artifact-update",
};
/** Validate the wire wrapper before claiming a dispatch or creating execution state. */
export function readDshA2APayload(value) {
    const object = (entry, name) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
            throw new Error(`${name} must be an object`);
        return entry;
    };
    const payload = object(value, "payload");
    if (Object.hasOwn(payload, "workspace") || Object.hasOwn(payload, "execution"))
        throw new Error("A2A workspace and execution must be inside the dsh configuration block");
    if (Object.hasOwn(payload, "chatgpt"))
        throw new Error("A DSH A2A payload cannot contain a chatgpt configuration block");
    const optionalText = (fields, name) => {
        const entry = fields[name];
        if (entry === undefined || entry === null)
            return undefined;
        if (typeof entry !== "string" || !entry.trim().length || entry.trim().length > 256)
            throw new Error(`A2A ${name} must contain 1 to 256 characters when present`);
        return entry.trim();
    };
    const a2a = object(payload.a2a, "a2a");
    if (Object.hasOwn(a2a, "dsh") || Object.hasOwn(a2a, "chatgpt"))
        throw new Error("A2A configuration must be a sibling of a2a");
    if (!Object.hasOwn(payload, "dsh"))
        throw new Error("DSH execution requires a dsh object");
    const sessionId = optionalText(payload, "sessionId");
    let dsh;
    if (Object.hasOwn(payload, "dsh")) {
        const block = object(payload.dsh, "dsh");
        if (Object.keys(block).some(key => !["workspace", "execution"].includes(key)))
            throw new Error("A2A dsh configuration only accepts workspace and execution");
        const workspace = optionalText(block, "workspace");
        const execution = Object.hasOwn(block, "execution") ? readExecution(block.execution) : undefined;
        dsh = { ...(workspace !== undefined ? { workspace } : {}), ...(execution !== undefined ? { execution } : {}) };
    }
    return { a2a, ...(dsh !== undefined ? { dsh } : {}), ...(sessionId !== undefined ? { sessionId } : {}) };
}
/**
 * session/event types forwarded to the hub as `progress` events. Everything
 * else (assistant/chunk token stream, user/message prompt text, ...) stays
 * local.
 */
export const EVENT_WHITELIST = new Set([
    "turn/start",
    "turn/end",
    "step/start",
    "step/end",
    "tool/call",
    "tool/result",
    "agent/status",
    "subagent/start",
    "subagent/end",
]);
export const DEFAULT_HUB_URL = "http://localhost:5080/cluster-link/hub";
/**
 * Probe the host dsh version at runtime instead of hard-coding it.
 * The plugin physically lives inside the dsh host tree's node_modules, so
 * resolving a dsh package manifest from here yields the same physical module
 * the Host runs - its version IS the host dsh version. Falls back to
 * DEFAULT_DSH_VERSION only when nothing resolves (e.g. extracted client half).
 */
function probeHostDshVersion() {
    const require = createRequire(import.meta.url);
    for (const manifest of ["@deepseek-ai/dsh-agent/package.json", "@deepseek-ai/dsh-llm/package.json", "@deepseek-ai/dsh/package.json"]) {
        try {
            const version = require(manifest)?.version;
            if (typeof version === "string" && version.length > 0)
                return version;
        }
        catch {
            // not resolvable from this location - try next manifest
        }
    }
    return DEFAULT_DSH_VERSION;
}
export const DEFAULT_DSH_VERSION = "unknown";
/**
 * Fallback config file location when the process env carries no SUNSET_*
 * values (e.g. an externally managed production instance whose env cannot be
 * changed): `$DSH_HOME/dsh-node-agent.json`, or the path in SUNSET_CONFIG_FILE.
 */
export const DEFAULT_CONFIG_FILE = "/data/dsh-home/dsh-node-agent.json";
function positiveInt(value, fallback) {
    if (!value)
        return fallback;
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}
export function loadConfig(env = process.env) {
    const fromEnv = {
        contextBindingsFile: resolve(env.SUNSET_CONTEXT_BINDINGS_FILE ?? `${env.SUNSET_CONFIG_FILE ? dirname(env.SUNSET_CONFIG_FILE) : env.DSH_HOME ?? dirname(DEFAULT_CONFIG_FILE)}/dsh-node-agent-contexts.json`),
        profileScope: env.SUNSET_PROFILE_SCOPE ? resolve(env.SUNSET_PROFILE_SCOPE) : undefined,
        hubUrl: env.SUNSET_HUB_URL ?? DEFAULT_HUB_URL,
        nodeToken: env.SUNSET_NODE_TOKEN ?? "",
        nodeId: env.SUNSET_NODE_ID ?? "",
        maxConcurrency: positiveInt(env.SUNSET_MAX_CONCURRENCY, 4),
        heartbeatIntervalMs: positiveInt(env.SUNSET_HEARTBEAT_INTERVAL_MS, 30_000),
        eventBatchMs: positiveInt(env.SUNSET_EVENT_BATCH_MS, 100),
        eventBufferSize: positiveInt(env.SUNSET_EVENT_BUFFER_SIZE, 1000),
        logBufferSize: positiveInt(env.SUNSET_LOG_BUFFER_SIZE, 500),
        workspace: env.SUNSET_WORKSPACE ?? process.cwd(),
        workspaceRoots: parseRoots(env.SUNSET_WORKSPACE_ROOTS),
        dshVersion: env.SUNSET_DSH_VERSION ?? probeHostDshVersion(),
    };
    // When the process env lacks the required node identity (externally managed
    // production instance), fall back to the config file so the plugin still
    // loads without touching the host's environment.
    if (fromEnv.nodeToken && fromEnv.nodeId)
        return fromEnv;
    const file = readConfigFile(env.SUNSET_CONFIG_FILE ?? DEFAULT_CONFIG_FILE);
    return {
        ...fromEnv,
        hubUrl: file.hubUrl ?? fromEnv.hubUrl,
        nodeToken: file.nodeToken ?? fromEnv.nodeToken,
        nodeId: file.nodeId ?? fromEnv.nodeId,
        maxConcurrency: file.maxConcurrency ?? fromEnv.maxConcurrency,
        heartbeatIntervalMs: file.heartbeatIntervalMs ?? fromEnv.heartbeatIntervalMs,
        eventBatchMs: file.eventBatchMs ?? fromEnv.eventBatchMs,
        eventBufferSize: file.eventBufferSize ?? fromEnv.eventBufferSize,
        logBufferSize: file.logBufferSize ?? fromEnv.logBufferSize,
        workspace: file.workspace ?? fromEnv.workspace,
        workspaceRoots: file.workspaceRoots ?? fromEnv.workspaceRoots,
        dshVersion: file.dshVersion ?? fromEnv.dshVersion,
    };
}
/** Parse a PATH-style (":") separated root list; empty entries are dropped. */
function parseRoots(value) {
    return (value ?? "").split(":").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}
/** Read and validate the fallback config file; missing/malformed → defaults. */
export function readConfigFile(path) {
    try {
        const raw = readFileSync(path, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
            return {};
        const record = parsed;
        const pickString = (key) => (typeof record[key] === "string" && record[key] !== "" ? record[key] : undefined);
        const pickInt = (key) => (typeof record[key] === "number" && Number.isFinite(record[key]) && record[key] > 0 ? record[key] : undefined);
        const pickRoots = () => {
            const raw = record["workspaceRoots"];
            if (!Array.isArray(raw))
                return undefined;
            const roots = raw.filter((entry) => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim());
            return roots.length > 0 ? roots : undefined;
        };
        return {
            hubUrl: pickString("hubUrl"),
            nodeToken: pickString("nodeToken"),
            nodeId: pickString("nodeId"),
            maxConcurrency: pickInt("maxConcurrency"),
            heartbeatIntervalMs: pickInt("heartbeatIntervalMs"),
            eventBatchMs: pickInt("eventBatchMs"),
            eventBufferSize: pickInt("eventBufferSize"),
            logBufferSize: pickInt("logBufferSize"),
            workspace: pickString("workspace"),
            workspaceRoots: pickRoots(),
            dshVersion: pickString("dshVersion"),
        };
    }
    catch {
        return {};
    }
}
