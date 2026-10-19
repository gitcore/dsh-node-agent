import assert from "node:assert/strict";
import test from "node:test";
import { readWebLaunchToken, reportWebAuthorization } from "../src/connection/web-authorization.ts";
import { ReconnectPolicy } from "../lib/connection/reconnect-policy.js";
import { HubConnectionManager } from "../lib/connection/hub-connection.js";

const token = "unit-test-launch-token-1234567890";

test("reads the current process credential from the DSH service", () => {
  const connection = { authenticatedUrl: base => `${base}/?token=${token}` };
  assert.equal(readWebLaunchToken(connection), token);
});

test("missing, duplicate or malformed credentials fail without exposing the value", () => {
  for (const query of ["", "?token=short", `?token=${token}&token=${token}`, "?token=secret%2Finvalid"]) {
    assert.throws(() => readWebLaunchToken({ authenticatedUrl: () => `http://localhost/${query}` }),
      { message: "DSH did not provide a valid web launch credential." });
  }
});

test("reports only through the private SignalR method and reads fresh credentials each time", async () => {
  const calls = [];
  const hub = { invoke: async (...args) => { calls.push(args); } };
  let current = token;
  await reportWebAuthorization(hub, "https://paper.example/cluster-link/hub", () => current);
  current += "-restarted";
  await reportWebAuthorization(hub, "https://paper.example/cluster-link/hub", () => current);
  assert.deepEqual(calls, [["reportWebAuthorization", token], ["reportWebAuthorization", current]]);
});

test("refuses remote and lookalike plaintext hosts before reading the token", async () => {
  let read = false;
  for (const host of ["192.168.31.188", "paper.example", "localhost.example", "host.docker.internal.example", "localhost@paper.example"]) {
    await assert.rejects(reportWebAuthorization({ invoke: async () => assert.fail() },
      `http://${host}:5080/cluster-link/hub`, () => { read = true; return token; }), /HTTPS/);
  }
  assert.equal(read, false);
});

test("allows local HTTP including Docker Desktop host for private reports", async () => {
  const calls = [];
  for (const host of ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]) {
    await reportWebAuthorization({ invoke: async (...args) => { calls.push(args); } },
      `http://${host}:5080/cluster-link/hub`, () => token);
  }
  assert.deepEqual(calls, Array.from({ length: 4 }, () => ["reportWebAuthorization", token]));
});

test("permits local-only HTTP and propagates report failures", async () => {
  const hub = { invoke: async () => { throw new Error("unavailable"); } };
  await assert.rejects(reportWebAuthorization(hub, "http://127.0.0.1:5080/cluster-link/hub", () => token), /unavailable/);
});

test("registration and reconnection report credentials privately; errors are redacted and explicit refresh re-reports", async () => {
  const calls = [], logs = [];
  let fail = false;
  const manager = new HubConnectionManager({ hubUrl: "https://paper.example/cluster-link/hub", nodeId: "7", dshVersion: "0.1.3-alpha.2" },
    { onRegistered() {}, onStateChange() {}, onPayloadDispatched() {} },
    { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) }, () => token, new ReconnectPolicy(), async () => []);
  manager.connection = {
    state: "Connected",
    invoke: async (method, ...args) => {
      calls.push([method, ...args]);
      if (method === "reportWebAuthorization" && fail) throw new Error(token);
      if (method === "reportCapabilities") return { acceptedRevision: args[0].revision };
      return { nodeId: "7", connectionId: "test-connection", link: {} };
    }
  };
  manager.setState("connected");
  await manager.register();
  assert.deepEqual(calls.map(row => row[0]), ["registerNode", "reportCapabilities", "readyNode", "reportWebAuthorization"]);
  calls.length = 0;
  fail = true;
  await manager.register();
  assert.equal(manager.webAuthorizationReported, false);
  fail = false;
  await manager.heartbeat();
  assert.equal(manager.webAuthorizationReported, false);
  await manager.refreshCapabilities();
  assert.deepEqual(calls.map(row => row[0]), ["registerNode", "reportCapabilities", "readyNode", "reportWebAuthorization", "heartbeat", "reportCapabilities", "readyNode", "reportWebAuthorization"]);
  assert.equal(manager.webAuthorizationReported, true);
  assert.equal(JSON.stringify(logs).includes(token), false);
});


test("mandatory readiness opens reporting before fast task completion and precedes optional web authorization", async () => {
  const calls = [];
  let registeredCallbacks = 0;
  const manager = new HubConnectionManager({ hubUrl: "https://paper.example/cluster-link/hub", nodeId: "7" },
    { onRegistered() { registeredCallbacks++; }, onStateChange() {}, onPayloadDispatched() {} },
    { info() {}, warn() {}, error() {} }, () => { throw new Error("optional credential missing"); }, new ReconnectPolicy(), async () => []);
  manager.connection = { state: "Connected", invoke: async (method, argument) => {
    calls.push(method);
    if (method === "readyNode") {
      assert.equal(manager.registered, true);
      assert.equal(await manager.reportPayload({ payloadType: "dsh.a2a.task-status-update" }), true);
    }
    if (method === "reportCapabilities") return { acceptedRevision: argument.revision };
    return { nodeId: "7", connectionId: "new", link: {} };
  }};
  manager.setState("connected");
  await manager.register();
  assert.deepEqual(calls, ["registerNode", "reportCapabilities", "readyNode", "reportPayload"]);
  assert.equal(registeredCallbacks, 1);
  assert.equal(manager.isReady, true);
  assert.equal(manager.webAuthorizationReported, false);
});

test("missing readiness support fails closed without heartbeat or web-auth fallback", async () => {
  const calls = [];
  const manager = new HubConnectionManager({ hubUrl: "https://paper.example/cluster-link/hub", nodeId: "7" },
    { onRegistered() { assert.fail("unsupported readiness must not finish registration"); }, onStateChange() {}, onPayloadDispatched() {} },
    { info() {}, warn() {}, error() {} }, () => token, new ReconnectPolicy(), async () => []);
  manager.connection = { state: "Connected", invoke: async (method, argument) => {
    calls.push(method);
    if (method === "readyNode") throw new Error("Unknown method");
    if (method === "reportCapabilities") return { acceptedRevision: argument.revision };
    return { nodeId: "7", connectionId: "new", link: {} };
  }};
  manager.setState("connected");
  await manager.register();
  assert.equal(manager.registered, true);
  assert.deepEqual(calls, ["registerNode", "reportCapabilities", "readyNode"]);
});
