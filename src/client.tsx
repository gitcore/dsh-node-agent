/**
 * Client half: registers the "集群" global sidebar entry and mounts the
 * clusterService remote with hand-written strict codecs (the client gateway
 * rejects src-json descriptors, so every codec is {mode:'strict'} with a
 * passthrough schema).
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { InvocationDescriptor } from "@deepseek-ai/dsh-typert-protocol";
// Sidebar slot declarations (sidebar.panellist) — a real type import forces
// the ambient SlotMap augmentation into the program.
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type { ActiveTaskView, ClusterStatusView, MetricsView, RecentTaskView } from "./protocol.js";
import type { LogEntry } from "./services/log-buffer.js";
import { ClusterPage, type ClusterPanelFace } from "./cluster-view.js";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface TypertRemoteNamespaceMap {
    clusterService: {
      getStatus(): Promise<RemoteResult<ClusterStatusView>>;
      getActiveTasks(): Promise<RemoteResult<ActiveTaskView[]>>;
      getRecentTasks(): Promise<RemoteResult<RecentTaskView[]>>;
      getLogs(level?: string): Promise<RemoteResult<LogEntry[]>>;
      getMetrics(): Promise<RemoteResult<MetricsView>>;
      connectToHub(): Promise<RemoteResult<{ state: string }>>;
    };
  }
}

/** The client gateway returns every remote call as a {ok, value} envelope. */
export interface RemoteResult<T> {
  ok: boolean;
  value?: T;
  error?: unknown;
}

/** Unwrap the gateway envelope; rejects on !ok (the RPC error or a clear text). */
async function unwrap<T>(result: Promise<RemoteResult<T>>): Promise<T> {
  const answered = await result;
  if (!answered.ok) {
    const detail =
      typeof answered.error === "object" && answered.error !== null && "message" in answered.error
        ? String((answered.error as { message: unknown }).message)
        : String(answered.error ?? "unknown error");
    throw new Error(`clusterService: ${detail}`);
  }
  return answered.value as T;
}

export const name = "dsh-node-agent";

/**
 * Official client-face hard dependencies, mirroring the official packages:
 *   - @deepseek-ai/dsh-client-ui-goal:
 *       const inject = ["slots", "sessions", "remote", "remote.goals",
 *                       "locale", "conversationEvents"];
 *   - @deepseek-ai/dsh-client-ui-plan:
 *       const inject = ["slots", "remote", "remote.commands", "locale"];
 *
 * The dotted Typert child key "remote.clusterService" is deliberately NOT
 * declared here. Official UI packages may declare "remote.<ns>" because their
 * namespaces are provided by @deepseek-ai/dsh-api-remotes' pre-generated
 * client assemblies before any UI plugin applies. This plugin instead
 * provides the namespace itself via remote.$mount inside apply() (a
 * third-party package has no generated client assembly), so hard-injecting
 * "remote.clusterService" would leave the Browser fiber pending forever,
 * waiting for a service only its own apply would register. The child
 * namespace is resolved lazily via ctx.get() at call time instead (see
 * cluster() below).
 */
export const inject = ["remote", "slots"];

const strict = (typeSymbol: string) => ({
  mode: "strict" as const,
  typeSymbol,
  create: () => ({ parse: (value: unknown) => value }),
});

const param = (name: string) => ({
  name,
  wire: name,
  source: "json" as const,
  codec: strict(`${name}Param`),
});

const direct = (method: string, parameters: InvocationDescriptor["parameters"] = []): InvocationDescriptor => ({
  id: `src:clusterService#clusterService/${method}`,
  service: "clusterService",
  namespace: "clusterService",
  method,
  invocation: { kind: "direct" },
  parameters,
  result: strict(`${method}Result`),
});

export const descriptors: InvocationDescriptor[] = [
  direct("getStatus"),
  direct("getActiveTasks"),
  direct("getRecentTasks"),
  direct("getLogs", [param("level")]),
  direct("getMetrics"),
  direct("connectToHub"),
];

export function apply(ctx: ClientContext): void {
  const remote = ctx.get("remote") as ClientContext["remote"] | undefined;
  const slots = ctx.get("slots") as ClientContext["slots"] | undefined;
  if (!remote || !slots) {
    throw new Error("DSH client remote/slots services are unavailable");
  }

  // Mount the namespace before publishing views that consume it.
  // $mount registers the "remote.clusterService" service key on the client.
  ctx.effect(async () => remote.$mount({ package: "dsh-node-agent", descriptors }));

  // Views are registered only after this namespace is mounted.
  const cluster = (): ClientContext["remote"]["clusterService"] => {
    const service = ctx.get("remote.clusterService") as ClientContext["remote"]["clusterService"] | undefined;
    if (!service) throw new Error("集群服务尚未就绪");
    return service;
  };

  const face = (): ClusterPanelFace => ({
    // The gateway returns {ok, value} envelopes — unwrap before handing the
    // data to the view (a raw envelope crashes the view: tasks.map is not a
    // function, and the slot system removes the crashed entry).
    getStatus: () => unwrap(cluster().getStatus()),
    getActiveTasks: () => unwrap(cluster().getActiveTasks()),
    getRecentTasks: () => unwrap(cluster().getRecentTasks()),
    getLogs: (level?: string) => unwrap(cluster().getLogs(level)),
    getMetrics: () => unwrap(cluster().getMetrics()),
    connectToHub: () => unwrap(cluster().connectToHub()),
  });

  ctx.inject(["remote.clusterService"], (scope) => {
    scope.slots.inject("main", () => scope.slots.register({
      name: "main", key: "sunset-cluster", inject: face,
    }, ClusterPage));
    scope.slots.inject("sidebar.panellist", () => scope.slots.register({
      name: "sidebar.panellist", id: "sunset-cluster", order: 10, label: "集群",
    }, ClusterIcon));
  });
}

function ClusterIcon({ size = 20 }: { size?: number }): React.JSX.Element {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <circle cx="12" cy="5" r="3"/><circle cx="5" cy="18" r="3"/><circle cx="19" cy="18" r="3"/>
    <path d="M10.5 7.5 6.5 15.5M13.5 7.5 17.5 15.5M8 18h8"/>
  </svg>;
}
