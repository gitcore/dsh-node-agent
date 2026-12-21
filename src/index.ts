/**
 * dsh-node-agent — Host half. Mounts the SignalR node connection to the
 * ClusterLinkHub, task intake/execution via ctx.agents.create, event relay,
 * and the clusterService remote face for the client UI.
 *
 * Error-isolation stance: apply() only wires effects; every async path is
 * caught and logged — the plugin must never throw into the Host.
 */
import { buildDshCapabilities } from "./capabilities.js";
import type { Context } from "@deepseek-ai/cordis";
import { loadConfig, type ClusterLinkPayloadEnvelope } from "./protocol.js";
import { LogBuffer, createLogger } from "./services/log-buffer.js";
import { errorMessage, HubConnectionManager, type HubCallbacks } from "./connection/hub-connection.js";
import { ReconnectPolicy } from "./connection/reconnect-policy.js";
import { RuntimeContextStore } from "./task/runtime-context-store.js";
import { ContextRegistry } from "./task/context-registry.js";
import { TaskRegistry } from "./task/task-registry.js";
import { TaskIntake, type IntakeCounters } from "./task/task-intake.js";
import { EventRelay } from "./events/event-relay.js";
import { EventBuffer } from "./events/event-buffer.js";
import { ClusterService } from "./services/cluster-service.js";
import { readWebLaunchToken } from "./connection/web-authorization.js";
import type { WebEntryUrl } from "@deepseek-ai/dsh-host-webserver";

export const name = "dsh-node-agent";

/** Required catalog/execution services must be active before the first connection/report. */
export const inject = ["agents", "sessions", "sessionPersistence", "webServer", "agentPresets", "agentDefaultModel", "llm", "workspaceRegistry"];

export function apply(ctx: Context): void {
  const config = loadConfig();
  const logBuffer = new LogBuffer(config.logBufferSize);
  const log = createLogger(ctx, logBuffer, config.nodeId);
  const registry = new TaskRegistry();
  const contexts = new ContextRegistry(log);
  const profile = ctx.get("profileContext") as { dir?: string } | undefined;
  const profileScope = config.profileScope ?? profile?.dir;
  if (!profileScope) throw new Error("context-binding-profile-scope-required");
  const bindings = new RuntimeContextStore(config.contextBindingsFile, { hubUrl: config.hubUrl, nodeId: config.nodeId, profile: profileScope });
  const counters: IntakeCounters = { processedTasks: 0, failedTasks: 0 };
  const eventBuffer = new EventBuffer(config.eventBufferSize);
  eventBuffer.setContextResolver((taskId) => registry.get(taskId)?.contextId ?? registry.knownContextOf(taskId));

  let intake: TaskIntake;

  const callbacks: HubCallbacks = {
    onStateChange: (state) => {
      log.info("connection", `state -> ${state}`);
      if (state === "connected") void eventBuffer.drain(hub, log);
    },
    onRegistered: () => {
      log.info("connection", "registered; draining buffered events");
      void eventBuffer.drain(hub, log);
    },
    onPayloadDispatched: (payload: ClusterLinkPayloadEnvelope) => intake.onPayloadDispatched(payload),
  };

  const readWebToken = () => {
    const webServer = ctx.get("webServer");
    if (!webServer) throw new Error("DSH web server service is unavailable.");
    const entries: WebEntryUrl[] = [];
    ctx.emit(webServer, "webserver/entry-url", "http://127.0.0.1", entries);
    return readWebLaunchToken(entries);
  };
  const hub = new HubConnectionManager(config, callbacks, log, readWebToken, new ReconnectPolicy(), () => buildDshCapabilities(ctx, config, readWebToken));
  const relay = new EventRelay(ctx, contexts, (runtimeAgentId) => intake?.contextIdForRuntimeAgent(runtimeAgentId), registry, eventBuffer, log);
  intake = new TaskIntake(ctx, config, registry, contexts, hub, relay, log, counters, bindings);

  // Batching window: drain the relay queue on a fixed cadence; also the
  // offline-buffer retry loop when the hub is down.
  const flushTimer = setInterval(() => void eventBuffer.drain(hub, log), config.eventBatchMs);
  ctx.effect(() => () => clearInterval(flushTimer), "node-agent: flush timer");

  // Remote face for the client UI.
  new ClusterService(ctx, { hub, registry, logBuffer, eventBuffer, config, counters });

  // SDK exposes only these confirmed catalog-related events. Workspace changes
  // are read on startup/reconnect/explicit manager refresh, never a made-up event.
  ctx.on("llm/adapters-updated", () => { void hub.refreshCapabilities(); });
  ctx.on("settings/document-updated", () => { void hub.refreshCapabilities(); });

  // Connect (fire-and-forget; start() is internally error-isolated).
  void hub.start().catch((error) => log.error("connection", `start threw: ${errorMessage(error)}`));

  // Teardown: stop the connection, stop all running agents, clear state.
  ctx.effect(() => () => {
    log.info("connection", "plugin unloading: stopping connection and tasks");
    void hub.stop();
    void intake.disposeAll();
    relay.clear();
    eventBuffer.clear();
  });
}
