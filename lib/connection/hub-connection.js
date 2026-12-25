/**
 * SignalR connection manager for the ClusterLinkHub: connect (WebSockets +
 * skipNegotiation), register the node, heartbeat, report task events, send
 * A2A messages, and re-register on automatic reconnect. Every async path is
 * error-isolated; the node key never touches logs.
 */
import { HubConnectionBuilder, HubConnectionState, HttpTransportType, LogLevel } from "@microsoft/signalr";
import { DSH_ENDPOINT_TYPE } from "../protocol.js";
import { ReconnectPolicy } from "./reconnect-policy.js";
import { CapabilityPublisher } from "../capabilities.js";
import { reportWebAuthorization } from "./web-authorization.js";
export function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
export class HubConnectionManager {
    config;
    callbacks;
    log;
    readWebToken;
    policy;
    buildCapabilities;
    connection;
    _state = "disconnected";
    registered = false;
    generation = 0;
    publisher;
    connectedAt = 0;
    stopped = false;
    heartbeatTimer;
    retryTimer;
    retryAttempt = 0;
    snapshot;
    metrics = { reportsSent: 0, reportsFailed: 0 };
    constructor(config, callbacks, log, readWebToken, policy = new ReconnectPolicy(), buildCapabilities = async () => { throw new Error("capability-source-required"); }) {
        this.config = config;
        this.callbacks = callbacks;
        this.log = log;
        this.readWebToken = readWebToken;
        this.policy = policy;
        this.buildCapabilities = buildCapabilities;
    }
    get state() {
        return this._state;
    }
    /** Connected AND registered: the only state in which hub calls succeed. */
    get isReady() {
        return this._state === "connected" && this.registered;
    }
    get isConnected() {
        return this._state === "connected";
    }
    get registeredSnapshot() {
        return this.snapshot;
    }
    get connectedForMs() {
        return this.isConnected && this.connectedAt > 0 ? Date.now() - this.connectedAt : 0;
    }
    get eventMetrics() {
        return { ...this.metrics };
    }
    async start() {
        if (this.stopped)
            return;
        if (this.starting)
            return this.starting;
        this.starting = this.runStart().finally(() => {
            this.starting = undefined;
        });
        await this.starting;
    }
    /** Manual-connect entrypoint: idempotent, safe while auto-retry is pending. */
    requestConnect() {
        if (this.stopped || this.isConnected || this.starting)
            return this._state;
        void this.start().catch(() => {
            /* runStart logs internally */
        });
        return this._state;
    }
    starting;
    async runStart() {
        // A manual connect cancels any pending backoff retry and skips when a
        // connection is already being established or established.
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
        if (this.isConnected)
            return;
        if (this.connection && this.connection.state !== HubConnectionState.Disconnected)
            return;
        if (!this.config.nodeId || !this.config.nodeToken) {
            this.setState("misconfigured");
            this.log.error("connection", "missing SUNSET_NODE_ID or SUNSET_NODE_TOKEN; plugin stays offline");
            return;
        }
        const connection = new HubConnectionBuilder()
            .withUrl(this.config.hubUrl, {
            accessTokenFactory: () => this.config.nodeToken,
            transport: HttpTransportType.WebSockets,
            skipNegotiation: true,
        })
            .configureLogging(LogLevel.None)
            .withAutomaticReconnect(this.policy.schedule)
            .build();
        this.connection = connection;
        connection.onreconnecting((error) => {
            if (connection !== this.connection)
                return;
            this.registered = false;
            this.publisher = undefined;
            this.generation++;
            this.setState("reconnecting");
            this.log.warn("connection", `reconnecting: ${error?.message ?? "unknown"}`);
        });
        connection.onreconnected(async () => {
            if (connection !== this.connection)
                return;
            // A successful automatic reconnect starts a fresh connected interval.
            this.connectedAt = Date.now();
            this.setState("connected");
            this.log.info("connection", "reconnected; re-registering");
            await this.register();
        });
        connection.onclose((error) => {
            if (connection !== this.connection)
                return;
            this.connection = undefined;
            this.clearHeartbeat();
            this.publisher = undefined;
            this.generation++;
            this.registered = false;
            this.snapshot = undefined;
            if (this.stopped) {
                this.setState("disconnected");
                return;
            }
            // SignalR ends its built-in reconnect schedule here. Start a fresh
            // retry loop so the node comes back without a manual connect.
            this.log.warn("connection", `closed: ${error?.message ?? "clean"}; retrying automatically`);
            this.scheduleRetry();
        });
        connection.on("refreshCapabilities", (request) => void this.refreshCapabilities(request.requestId));
        connection.on("payloadDispatched", (payload) => this.safe("onPayloadDispatched", () => this.callbacks.onPayloadDispatched(payload)));
        this.setState("connecting");
        try {
            await connection.start();
            if (this.stopped)
                return;
            this.connectedAt = Date.now();
            this.retryAttempt = 0;
            this.setState("connected");
            this.log.info("connection", "connected");
            await this.register();
            this.startHeartbeat();
        }
        catch (error) {
            // Automatic reconnect only covers drops after an established connection;
            // failed starts (initial or after a closed connection) use this loop.
            if (this.connection === connection)
                this.connection = undefined;
            this.log.warn("connection", `connect failed: ${errorMessage(error)}; retrying`);
            this.scheduleRetry();
        }
    }
    scheduleRetry() {
        if (this.stopped || this.retryTimer)
            return;
        this.setState("reconnecting");
        const delay = this.policy.nextDelay(this.retryAttempt++);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.start().catch((error) => this.log.error("connection", `retry start threw: ${errorMessage(error)}`));
        }, delay);
    }
    async register() {
        const connection = this.connection;
        if (!connection || connection.state !== HubConnectionState.Connected) {
            this.registered = false;
            return;
        }
        this.registered = false;
        this.publisher = undefined;
        const generation = ++this.generation;
        try {
            const snapshot = await connection.invoke("registerNode", {
                protocolVersion: 4,
                endpointType: DSH_ENDPOINT_TYPE,
                nodeId: this.config.nodeId,
                nodeType: "dsh",
                link: { version: this.config.dshVersion },
            });
            if (generation !== this.generation || connection !== this.connection)
                return;
            this.snapshot = snapshot;
            this.registered = true;
            this.publisher = new CapabilityPublisher(this.buildCapabilities, (method, argument) => connection.invoke(method, argument), () => generation === this.generation && connection === this.connection && this.registered && connection.state === HubConnectionState.Connected);
            // Open the reporting gate before the server can dispatch an immediately finishing task.
            // This lifecycle handshake is mandatory and independent of optional web credentials.
            await this.publisher.refresh();
            await this.reportWebAuthorization();
            // Never log snapshot.key (the node secret).
            this.log.info("connection", `registerNode ok: nodeId=${snapshot.nodeId} displayName=${snapshot.link?.displayName ?? ""} connectionId=${snapshot.connectionId}`);
            this.callbacks.onRegistered();
        }
        catch (error) {
            if (generation === this.generation && !this.publisher)
                this.registered = false;
            this.log.error("connection", "registration/capability readiness failed");
        }
    }
    /** Event/manual-only directory refresh; never called by heartbeat. */
    async refreshCapabilities(requestId) {
        const publisher = this.publisher;
        if (!publisher)
            return;
        try {
            await publisher.refresh(requestId);
            if (publisher === this.publisher)
                await this.reportWebAuthorization();
        }
        catch {
            this.log.error("capabilities", "capability refresh failed; no ready revision was claimed");
        }
    }
    startHeartbeat() {
        this.clearHeartbeat();
        this.heartbeatTimer = setInterval(() => void this.heartbeat(), this.config.heartbeatIntervalMs);
    }
    webAuthorizationReported = false;
    async reportWebAuthorization() {
        this.webAuthorizationReported = false;
        if (!this.connection) {
            this.log.error("authorization", "web credential source is unavailable; authorization was not reported");
            return;
        }
        try {
            await reportWebAuthorization(this.connection, this.config.hubUrl, this.readWebToken);
            this.webAuthorizationReported = true;
            this.log.info("authorization", "web authorization reported privately");
        }
        catch {
            // Upstream errors can contain invocation arguments: never log the exception.
            this.log.error("authorization", "web authorization report failed; use an HTTP(S) IP address or HTTPS domain Hub and an updated server");
        }
    }
    async heartbeat() {
        if (!this.isReady)
            return;
        try {
            this.snapshot = await this.connection.invoke("heartbeat");
        }
        catch (error) {
            this.log.warn("connection", `heartbeat failed: ${errorMessage(error)}`);
        }
    }
    /** Report one node-to-Index upstream message; returns false when the hub is not ready (caller buffers). */
    async reportPayload(payload) {
        if (!this.isReady) {
            this.metrics.reportsFailed++;
            return false;
        }
        try {
            await this.connection.invoke("reportPayload", payload);
            this.metrics.reportsSent++;
            return true;
        }
        catch (error) {
            this.metrics.reportsFailed++;
            this.log.warn("events", `reportPayload(${payload.correlationId}, ${payload.payloadType}) failed: ${errorMessage(error)}`, payload.correlationId);
            return false;
        }
    }
    async stop() {
        this.stopped = true;
        this.clearHeartbeat();
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
        const connection = this.connection;
        this.connection = undefined;
        this.registered = false;
        this.publisher = undefined;
        this.generation++;
        if (connection) {
            try {
                await connection.stop();
            }
            catch {
                /* teardown: ignore */
            }
        }
        this.setState("disconnected");
    }
    setState(state) {
        if (this._state === state)
            return;
        this._state = state;
        this.safe("onStateChange", () => this.callbacks.onStateChange(state));
    }
    clearHeartbeat() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = undefined;
        }
    }
    safe(label, fn) {
        try {
            fn();
        }
        catch (error) {
            this.log.error("connection", `${label} threw: ${errorMessage(error)}`);
        }
    }
}
