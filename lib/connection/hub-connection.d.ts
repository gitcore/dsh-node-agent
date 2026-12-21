import type { ClusterLinkPayloadEnvelope, ClusterLinkPayloadReport, ClusterNodeSnapshot, PluginConfig } from "../protocol.js";
import { ReconnectPolicy } from "./reconnect-policy.js";
import type { Logger } from "../services/log-buffer.js";
import { type CapabilityDescriptor } from "../capabilities.js";
export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "misconfigured";
export interface HubCallbacks {
    onStateChange(state: ConnectionState): void;
    /** Fired right after a successful (re-)registration — the drain hook for the event buffer. */
    onRegistered(): void;
    onPayloadDispatched(payload: ClusterLinkPayloadEnvelope): void;
}
export interface HubEventMetrics {
    reportsSent: number;
    reportsFailed: number;
}
export declare function errorMessage(error: unknown): string;
export declare class HubConnectionManager {
    private readonly config;
    private readonly callbacks;
    private readonly log;
    private readonly readWebToken;
    private readonly policy;
    private readonly buildCapabilities;
    private connection;
    private _state;
    private registered;
    private generation;
    private publisher;
    private connectedAt;
    private stopped;
    private heartbeatTimer;
    private retryTimer;
    private retryAttempt;
    private snapshot;
    private readonly metrics;
    constructor(config: PluginConfig, callbacks: HubCallbacks, log: Logger, readWebToken: () => string, policy?: ReconnectPolicy, buildCapabilities?: () => Promise<CapabilityDescriptor[]>);
    get state(): ConnectionState;
    /** Connected AND registered: the only state in which hub calls succeed. */
    get isReady(): boolean;
    get isConnected(): boolean;
    get registeredSnapshot(): ClusterNodeSnapshot | undefined;
    get connectedForMs(): number;
    get eventMetrics(): HubEventMetrics;
    start(): Promise<void>;
    /** Manual-connect entrypoint: idempotent, safe while auto-retry is pending. */
    requestConnect(): ConnectionState;
    private starting;
    private runStart;
    private scheduleRetry;
    private register;
    /** Event/manual-only directory refresh; never called by heartbeat. */
    refreshCapabilities(requestId?: string): Promise<void>;
    private startHeartbeat;
    private webAuthorizationReported;
    private reportWebAuthorization;
    private heartbeat;
    /** Report one node-to-Index upstream message; returns false when the hub is not ready (caller buffers). */
    reportPayload(payload: ClusterLinkPayloadReport): Promise<boolean>;
    stop(): Promise<void>;
    private setState;
    private clearHeartbeat;
    private safe;
}
