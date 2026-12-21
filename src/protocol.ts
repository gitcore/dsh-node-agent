/**
 * Real ClusterLinkHub contract types, event whitelist, and plugin
 * configuration. Pure module: no Node-only or cordis imports, so the client
 * half can type-import from here without dragging host code.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Why a task reached a terminal state. */
export type FinishReason = "completed" | "error" | "blocked" | "aborted";

export interface LinkInfo {
  displayName?: string | null;
  version?: string | null;
  content?: string | null;
}

/** ClusterLink v4 endpoint types are immutable route roles; DSH registers this fixed role. */
export const DSH_ENDPOINT_TYPE = "dsh";

export interface EndpointHop {
  type: string;
  key: string;
}

/** Ordered hop-array address used on the wire. Text form is only for config/display. */
export type EndpointRoute = EndpointHop[];

const ENDPOINT_TYPE_PATTERN = /^[a-z][a-z0-9._-]{0,31}$/;
const ENDPOINT_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/** Validate a v4 EndpointRoute and return its canonical lower-case type spelling. */
export function readEndpointRoute(value: unknown): EndpointRoute {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8)
    throw new Error("endpoint route must contain 1 to 8 hops");
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("endpoint route hop must be an object");
    const hop = entry as Record<string, unknown>;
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
export function readOwnEndpointRoute(value: unknown, endpointType: string, nodeId: string): EndpointRoute {
  const route = readEndpointRoute(value);
  if (route[0]!.type !== endpointType || route[0]!.key !== nodeId)
    throw new Error("endpoint route does not start at this node");
  return route;
}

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
export function readExecution(value: unknown): DshExecutionOptions {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("execution must be an object");
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).some(key => !["agentPreset", "provider", "model", "reasoningEffort"].includes(key)))
    throw new Error("execution contains unsupported fields");
  const text = (name: string): string => {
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

/** Destination-owned configuration; it never changes official A2A JSON. */
export interface DshA2AConfiguration {
  execution?: DshExecutionOptions;
  workspace?: string;
}

export const DSH_A2A_PAYLOAD_TYPES = {
  message: "dsh.a2a.message",
  task: "dsh.a2a.task",
  taskStatusUpdate: "dsh.a2a.task-status-update",
  taskArtifactUpdate: "dsh.a2a.task-artifact-update",
} as const;

/** Common A2A fields with only this destination's optional configuration. */
export interface A2AClusterLinkPayload {
  dsh?: DshA2AConfiguration;
  /** Reserved DSH payload field. Never used as A2A/Chat context or runtime recovery state. */
  sessionId?: string;
  a2a: Record<string, unknown>;
}

/** Validate the wire wrapper before claiming a dispatch or creating execution state. */
export function readDshA2APayload(value: unknown): A2AClusterLinkPayload {
  const object = (entry: unknown, name: string): Record<string, unknown> => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${name} must be an object`);
    return entry as Record<string, unknown>;
  };
  const payload = object(value, "payload");
  if (Object.hasOwn(payload, "workspace") || Object.hasOwn(payload, "execution"))
    throw new Error("A2A workspace and execution must be inside the dsh configuration block");
  if (Object.hasOwn(payload, "chatgpt")) throw new Error("A DSH A2A payload cannot contain a chatgpt configuration block");
  const optionalText = (fields: Record<string, unknown>, name: string): string | undefined => {
    const entry = fields[name];
    if (entry === undefined || entry === null) return undefined;
    if (typeof entry !== "string" || !entry.trim().length || entry.trim().length > 256)
      throw new Error(`A2A ${name} must contain 1 to 256 characters when present`);
    return entry.trim();
  };
  const a2a = object(payload.a2a, "a2a");
  if (Object.hasOwn(a2a, "dsh") || Object.hasOwn(a2a, "chatgpt")) throw new Error("A2A configuration must be a sibling of a2a");
  if (!Object.hasOwn(payload, "dsh")) throw new Error("DSH execution requires a dsh object");
  const sessionId = optionalText(payload, "sessionId");
  let dsh: DshA2AConfiguration | undefined;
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
function probeHostDshVersion(): string {
  const require = createRequire(import.meta.url);
  for (const manifest of ["@deepseek-ai/dsh-agent/package.json", "@deepseek-ai/dsh-llm/package.json", "@deepseek-ai/dsh/package.json"]) {
    try {
      const version: unknown = require(manifest)?.version;
      if (typeof version === "string" && version.length > 0) return version;
    } catch {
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

function positiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PluginConfig {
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
  if (fromEnv.nodeToken && fromEnv.nodeId) return fromEnv;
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
function parseRoots(value: string | undefined): string[] {
  return (value ?? "").split(":").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** Read and validate the fallback config file; missing/malformed → defaults. */
export function readConfigFile(path: string): PluginConfigFile {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const pickString = (key: string): string | undefined => (typeof record[key] === "string" && record[key] !== "" ? (record[key] as string) : undefined);
    const pickInt = (key: string): number | undefined => (typeof record[key] === "number" && Number.isFinite(record[key] as number) && (record[key] as number) > 0 ? (record[key] as number) : undefined);
    const pickRoots = (): string[] | undefined => {
      const raw = record["workspaceRoots"];
      if (!Array.isArray(raw)) return undefined;
      const roots = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim());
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
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ */
/* Remote view types served to the client UI via clusterService.      */
/* ------------------------------------------------------------------ */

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
