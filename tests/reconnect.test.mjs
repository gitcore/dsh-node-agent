import assert from "node:assert/strict";
import test from "node:test";
import { HubConnectionBuilder, HubConnectionState } from "@microsoft/signalr";
import { ReconnectPolicy } from "../lib/connection/reconnect-policy.js";
import { HubConnectionManager } from "../lib/connection/hub-connection.js";

function fixtureConnection(events) {
  return {
    state: HubConnectionState.Connected,
    closeHandler: undefined,
    reconnectingHandler: undefined,
    reconnectedHandler: undefined,
    async start() { this.state = HubConnectionState.Connected; events.push("start"); },
    async stop() {
      if (this.state === HubConnectionState.Disconnected) return;
      this.state = HubConnectionState.Disconnected;
      this.closeHandler?.(undefined);
    },
    async invoke(method, argument) {
      events.push(method);
      if (method === "registerNode") return { nodeId: "7", endpointType: "dsh", nodeType: "dsh", connectionId: "connection-fixture", link: {} };
      if (method === "reportCapabilities") return { acceptedRevision: argument.revision };
      return {};
    },
    on(method, callback) { events.push(`on:${method}`); },
    onreconnecting(callback) { this.reconnectingHandler = callback; },
    onreconnected(callback) { this.reconnectedHandler = callback; },
    onclose(callback) { this.closeHandler = callback; },
  };
}

async function waitFor(predicate, timeout = 1_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("condition was not reached");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test("auto reconnect keeps retrying after SignalR exhausts its reconnect schedule", async () => {
  const originalBuild = HubConnectionBuilder.prototype.build;
  const connections = [];
  const events = [];
  const states = [];
  let registrations = 0;
  HubConnectionBuilder.prototype.build = function () {
    const connection = fixtureConnection(events);
    connections.push(connection);
    return connection;
  };
  const manager = new HubConnectionManager(
    { hubUrl: "http://127.0.0.1:5080/cluster-link/hub", nodeId: "7", nodeToken: "fixture-node-key",
      dshVersion: "0.1.7-rc.1", heartbeatIntervalMs: 60_000 },
    { onStateChange(state) { states.push(state); }, onRegistered() { registrations++; }, onPayloadDispatched() {} },
    { info() {}, warn() {}, error() {} },
    () => "fixture-web-token-1234567890",
    new ReconnectPolicy([0]),
    async () => [],
  );
  try {
    await manager.start();
    assert.equal(connections.length, 1);
    assert.equal(manager.state, "connected");

    connections[0].state = HubConnectionState.Reconnecting;
    connections[0].reconnectingHandler(new Error("connection dropped"));
    assert.equal(manager.state, "reconnecting");
    connections[0].state = HubConnectionState.Disconnected;
    connections[0].closeHandler();

    assert.equal(manager.state, "reconnecting");
    assert.equal(states.includes("disconnected"), false);
    await waitFor(() => connections.length === 2 && manager.state === "connected");
    assert.equal(registrations, 2);
    assert.deepEqual(states, ["connecting", "connected", "reconnecting", "connecting", "connected"]);
  } finally {
    await manager.stop();
    HubConnectionBuilder.prototype.build = originalBuild;
  }
});

test("automatic reconnect resets the displayed connected duration", async () => {
  const originalBuild = HubConnectionBuilder.prototype.build;
  const events = [];
  const states = [];
  let registrations = 0;
  HubConnectionBuilder.prototype.build = function () {
    return fixtureConnection(events);
  };
  const manager = new HubConnectionManager(
    { hubUrl: "http://127.0.0.1:5080/cluster-link/hub", nodeId: "7", nodeToken: "fixture-node-key",
      dshVersion: "0.3.0-rc.4", heartbeatIntervalMs: 60_000 },
    { onStateChange(state) { states.push(state); }, onRegistered() { registrations++; }, onPayloadDispatched() {} },
    { info() {}, warn() {}, error() {} },
    () => "fixture-web-token-1234567890",
    new ReconnectPolicy([0]),
    async () => [],
  );
  try {
    await manager.start();
    assert.equal(registrations, 1);
    assert.equal(manager.state, "connected");
    manager.connectedAt = Date.now() - 3_600_000;

    const connection = manager.connection;
    connection.state = HubConnectionState.Connected;
    await connection.reconnectedHandler();

    assert.equal(registrations, 2);
    assert.equal(manager.state, "connected");
    assert.ok(manager.connectedForMs < 2_000, `expected a fresh connected interval, got ${manager.connectedForMs}ms`);
  } finally {
    await manager.stop();
    HubConnectionBuilder.prototype.build = originalBuild;
  }
});
