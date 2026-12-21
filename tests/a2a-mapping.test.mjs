import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { resolve, join } from "node:path";
import { RuntimeContextStore } from "../lib/task/runtime-context-store.js";
import { SessionPersistenceNotFoundError, SessionAlreadyOwnedError, SessionPersistenceCorruptionError } from "@deepseek-ai/dsh-session-persistence";

import { DSH_A2A_PAYLOAD_TYPES, readDshA2APayload } from "../lib/protocol.js";
import { ContextRegistry } from "../lib/task/context-registry.js";
import { EventRelay } from "../lib/events/event-relay.js";
import { TaskIntake } from "../lib/task/task-intake.js";
import { TaskRegistry } from "../lib/task/task-registry.js";
import { EventBuffer } from "../lib/events/event-buffer.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const target = () => [{ type: "dsh", key: "1" }];

function envelope({ id = "cluster-dispatch-1", text = "hello", contextId, taskId, workspace, sessionId, execution } = {}) {
  return {
    id,
    target: target(),
    correlationId: null,
    payloadType: "dsh.a2a.message",
    payload: {
      dsh: {
        ...(execution !== undefined ? { execution } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
      },
      ...(sessionId ? { sessionId } : {}),
      a2a: {
        role: "ROLE_USER",
        messageId: `message-${id}`,
        parts: [{ text }],
        ...(contextId ? { contextId } : {}),
        ...(taskId ? { taskId } : {}),
      },
    },
    timestampUtc: new Date().toISOString(),
  };
}

function createHarness({ finishReason = "completed", replyText = "DSH reply", createError, presetMissing = false, presetError, presetBroken, modelError, maxConcurrency = 4, root, durable = new Map(), resumeError, statError, flushError, flushFalse = false, bindingWrite, workspaceRegistry } = {}) {
  mkdirSync(resolve(".tmp/dsh-conversation-continuity-20261002"), { recursive: true });
  root ??= mkdtempSync(resolve(".tmp/dsh-conversation-continuity-20261002/mock-"));
  const bindings = new RuntimeContextStore(join(root, "contexts.json"), { hubUrl: "http://fixture", nodeId: "1", profile: "/fixture-profile" }, bindingWrite);
  const reports = [];
  const work = { createCalls: 0, resumeCalls: 0, followupCalls: 0, resolveCalls: 0, mountCalls: 0, mounted: false, meta: undefined, model: "startup-model", agentOptions: undefined, selection: undefined };
  const logs = { info: [], warn: [], error: [] };
  const harnessLog = {
    info(_area, message) { logs.info.push(message); },
    warn(_area, message) { logs.warn.push(message); },
    error(_area, message) { logs.error.push(message); },
    debug() {},
  };
  const handle = {
    agent: {
      session: {
        id: "dsh-private-session", seq: 0, events: [],
        snapshotEvents() { return [...this.events]; },
      },
      followup() {
        assert.equal(work.mounted, true, "preset mounted before any prompt");
        work.followupCalls += 1;
        const session = this.session;
        session.seq += 1;
        session.events.push({ seq: session.seq, type: "turn/start", time: Date.now(), data: {} });
        session.seq += 1;
        session.events.push({ seq: session.seq, type: "assistant/message", time: Date.now(), data: { message: { content: [{ type: "text", text: replyText }] } } });
        session.seq += 1;
        session.events.push({ seq: session.seq, type: "turn/end", time: Date.now(), data: { reason: { kind: finishReason } } });
      },
      async whenIdle() {},
      cancel() {},
    },
    dispose: async () => {},
  };
  const ctx = {
    get(name) {
      if (name === "workspaceRegistry") return workspaceRegistry ?? { get: () => undefined,
        list: () => [{ id: "fixture-default", title: "Default fixture workspace", path: realpathSync("/tmp"), async attachSession() {} }] };
      if (name === "llm") return { async resolveCallConfig(selection) {
        work.selection = selection;
        if (modelError) throw modelError;
        return selection;
      } };
      if (name === "agentDefaultModel") return { currentSelection() { return { provider: "test-provider", model: work.model }; } };
      if (name !== "agentPresets" || presetMissing) return undefined;
      return {
        async resolve(id) { work.resolveCalls++; work.preset = id ?? "configured-preset"; return { id: work.preset, ...(presetBroken ? { broken: presetBroken } : {}) }; },
        async mount(_agentCtx, id) {
          work.mountCalls++;
          assert.equal(id, work.preset);
          if (presetError) throw presetError;
          await Promise.resolve();
          work.mounted = true;
        },
      };
    },
    on() {},
    agents: {
      async create(options) {
        work.createCalls += 1;
        if (createError) throw createError;
        handle.agent.session.id = options.sessionId;
        handle.agent.session.header = { id: options.sessionId, ...options.meta };
        work.meta = options.meta;
        work.agentOptions = options.agentOptions;
        await options.setup({ on() { return () => {}; } });
        return handle;
      },
      async resume(options) {
        work.resumeCalls++;
        if (resumeError) throw resumeError;
        const stored = durable.get(options.resumeSessionId);
        if (!stored) throw new SessionPersistenceNotFoundError(options.resumeSessionId);
        handle.agent.session.id = options.resumeSessionId;
        handle.agent.session.header = structuredClone(stored.header);
        handle.agent.session.events = structuredClone(stored.events);
        handle.agent.session.seq = stored.seq;
        work.agentOptions = options.agentOptions;
        await options.setup({ on() { return () => {}; } });
        return handle;
      },
    },
    sessionPersistence: { async stat(id) { if (statError) throw statError; const stored = durable.get(id); return stored && { header: structuredClone(stored.header) }; } },
    sessions: { flush: async (session) => {
      if (flushError) throw flushError;
      if (flushFalse) return false;
      durable.set(session.id, { header: structuredClone(session.header), events: structuredClone(session.events), seq: session.seq });
      return true;
    } },
  };
  const registry = new TaskRegistry();
  const contexts = new ContextRegistry(harnessLog);
  let intake;
  const relay = new EventRelay(
    ctx,
    contexts,
    (runtimeAgentId) => intake?.contextIdForRuntimeAgent(runtimeAgentId),
    registry,
    new EventBuffer(10),
    harnessLog,
  );
  intake = new TaskIntake(
    ctx,
    { nodeId: "1", maxConcurrency, workspaceRoots: [], workspace: "/tmp", contextBindingsFile: join(root,"contexts.json") },
    registry,
    contexts,
    { reportPayload: async (payload) => { reports.push(payload); return true; } },
    relay,
    harnessLog,
    { processedTasks: 0, failedTasks: 0 },
    bindings,
  );
  return { intake, reports, registry, contexts, work, logs, bindings, root, durable, handle };
}

async function waitFor(predicate) {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), "timed out");
}

function assertTerminalFailure(report, messagePattern, expectedContextId) {
  assert.equal(report.payload.a2a.status.state, "TASK_STATE_FAILED");
  assert.ok(report.payload.a2a.taskId, "failure has an opaque A2A taskId");
  assert.ok(report.payload.a2a.contextId, "official A2A wire requires a non-empty contextId");
  if (expectedContextId) assert.equal(report.payload.a2a.contextId, expectedContextId);
  assert.equal("sessionId" in report.payload, false, "untrusted DSH sessionId must be omitted");
  assert.ok(report.payload.a2a.status.message.messageId, "failure has a legal A2A messageId");
  assert.match(report.payload.a2a.status.message.parts[0].text, messagePattern);
}

function assertRejectedBeforeClaim(request) {
  const h = createHarness();
  let claimCalls = 0;
  const claim = h.registry.claimDispatch.bind(h.registry);
  h.registry.claimDispatch = (...args) => { claimCalls += 1; return claim(...args); };
  h.intake.onPayloadDispatched(request);
  assert.equal(claimCalls, 0, "invalid wire cannot enter the dedup ledger");
  assert.equal(h.work.createCalls, 0);
  assert.equal(h.work.followupCalls, 0);
  assert.equal(h.registry.activeCount(), 0);
  assert.equal(h.contexts.list().length, 0);
  assert.equal(h.reports.length, 0);
  assert.ok(h.logs.warn.length + h.logs.error.length > 0, "rejection is explicit in node logs");
  return h;
}

test("DSH wire names and normalized destination configuration match the shared contract", () => {
  assert.deepEqual(Object.values(DSH_A2A_PAYLOAD_TYPES), [
    "dsh.a2a.message", "dsh.a2a.task", "dsh.a2a.task-status-update", "dsh.a2a.task-artifact-update",
  ]);
  const a2a = { role: "ROLE_USER", parts: [{ text: "hello" }], messageId: "message", opaque: { nested: true } };
  const parsed = readDshA2APayload({ a2a, dsh: { workspace: "  named workspace  " }, sessionId: "  reserved  " });
  assert.equal(parsed.a2a, a2a, "official A2A JSON is not rewritten");
  assert.deepEqual(parsed.dsh, { workspace: "named workspace" });
  assert.equal(parsed.sessionId, "reserved");
  assert.throws(() => readDshA2APayload({ a2a }), /requires a dsh object/);
  assert.deepEqual(readDshA2APayload({ a2a, dsh: { workspace: null }, sessionId: null }), { a2a, dsh: {} });
});

for (const prefix of ["a2a.message", "chatgpt.a2a.message", "dsh.a2a.task", "chatgpt.prompt.request"]) {
  test(`wrong inbound wire is refused before dedup: ${prefix}`, () => {
    assertRejectedBeforeClaim({ ...envelope(), payloadType: prefix });
  });
}

for (const [name, fields] of [
  ["old workspace", { workspace: "/old" }],
  ["old execution", { execution: {} }],
  ["mixed workspace", { workspace: "/old", dsh: { workspace: "/new" } }],
  ["mixed execution", { execution: {}, dsh: { execution: {} } }],
  ["wrong node", { chatgpt: {} }],
  ["dual blocks", { dsh: {}, chatgpt: {} }],
  ["null block", { dsh: null }],
  ["array block", { dsh: [] }],
  ["string block", { dsh: "not-object" }],
  ["unknown block field", { dsh: { prompt: "hidden" } }],
  ["invalid workspace", { dsh: { workspace: 123 } }],
  ["empty workspace", { dsh: { workspace: "   " } }],
  ["long workspace", { dsh: { workspace: "a".repeat(257) } }],
  ["array A2A", { a2a: [] }],
]) {
  test(`invalid node wrapper is refused before dedup: ${name}`, () => {
    const request = envelope();
    Object.assign(request.payload, fields);
    assertRejectedBeforeClaim(request);
  });
}

test("an empty destination block uses defaults and replays the identical terminal envelope", async () => {
  const h = createHarness();
  const request = envelope({ id: "empty-block" });
  request.payload.dsh = {};
  h.intake.onPayloadDispatched(request);
  await waitFor(() => terminalFor(h, "empty-block"));
  const terminal = structuredClone(terminalFor(h, "empty-block"));
  const previousReports = h.reports.length;
  h.intake.onPayloadDispatched({ ...structuredClone(request), payload: { ...structuredClone(request.payload), sessionId: "different-reserved" } });
  await waitFor(() => h.reports.length === previousReports + 1);
  assert.equal(h.work.createCalls, 1);
  assert.deepEqual(h.reports.at(-1), terminal);
  assert.equal(terminal.payloadType, "dsh.a2a.task-status-update");
  assert.deepEqual(Object.keys(terminal.payload), ["a2a"]);
});

test("namespaced DSH A2A input produces correlated status payloads and ignores reserved sessionId", async () => {
  const h = createHarness();
  h.intake.onPayloadDispatched(envelope({ id: "cluster-dispatch-42", sessionId: "prior-dsh-session" }));
  await waitFor(() => h.reports.some((item) => item.payloadType === "dsh.a2a.task-status-update" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));

  const completed = h.reports.find((item) => item.payload.a2a.status?.state === "TASK_STATE_COMPLETED");
  assert.deepEqual(completed.origin, target());
  assert.equal("toNodeId" in completed, false);
  assert.equal(completed.correlationId, "cluster-dispatch-42");
  assert.notEqual(completed.id, completed.correlationId);
  assert.equal("sessionId" in completed.payload, false, "DSH does not assign meaning to the reserved sessionId");
  assert.ok(completed.payload.a2a.taskId);
  assert.notEqual(completed.payload.a2a.taskId, completed.correlationId);
  assert.ok(completed.payload.a2a.status.message.messageId);
  assert.match(completed.payload.a2a.status.message.parts[0].text, /DSH reply/);
  assert.ok(h.reports.every((item) => item.payloadType === "dsh.a2a.task-status-update"));
});

test("bare A2A wire is rejected before claiming a dispatch or creating execution state", () => {
  const h = createHarness();
  const request = envelope({ id: "retired-wire" });
  request.payloadType = "a2a.message";
  h.intake.onPayloadDispatched(request);
  assert.equal(h.work.createCalls, 0);
  assert.equal(h.registry.activeCount(), 0);
  assert.equal(h.contexts.list().length, 0);
  assert.equal(h.reports.length, 0);
  assert.ok(h.logs.warn.some((message) => message.includes("invalid dsh.a2a.message payload")));
});

test("v4 target must start at this endpoint and reports preserve the full dispatch route as origin", async () => {
  const h = createHarness();
  const wrongNode = envelope({ id: "wrong-target" });
  wrongNode.target = [{ type: "dsh", key: "9" }];
  h.intake.onPayloadDispatched(wrongNode);
  const malformed = envelope({ id: "malformed-target" });
  malformed.target = [{ type: "dsh", key: "1", extra: true }];
  h.intake.onPayloadDispatched(malformed);
  assert.equal(h.reports.length, 0);
  assert.equal(h.registry.activeCount(), 0);
  assert.equal(h.contexts.list().length, 0);

  const request = envelope({ id: "route-report" });
  request.target = [{ type: "dsh", key: "1" }, { type: "hub", key: "nested" }];
  h.intake.onPayloadDispatched(request);
  await waitFor(() => h.reports.some((item) => item.correlationId === "route-report" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const report = h.reports.find((item) => item.correlationId === "route-report");
  assert.deepEqual(report.origin, request.target);
  assert.equal("target" in report, false);
  assert.equal("toNodeId" in report, false);

  const reportCount = h.reports.length;
  h.intake.onPayloadDispatched(envelope({ id: "route-report", text: "hello" }));
  assert.equal(h.reports.length, reportCount, "a changed target is a signature conflict, not an execution");
  assert.ok(h.logs.error.some((message) => message.includes("correlation conflict rejected")));
});

test("exact duplicate outer dispatch executes once while active and replays the identical terminal return", async () => {
  const h = createHarness();
  const request = envelope({ id: "dispatch-idempotent", text: "run once" });

  h.intake.onPayloadDispatched(request);
  h.intake.onPayloadDispatched(structuredClone(request));
  h.intake.onPayloadDispatched(envelope({ id: "dispatch-idempotent", text: "conflicting while active" }));
  await waitFor(() => h.reports.some((item) =>
    item.correlationId === "dispatch-idempotent" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));

  const original = structuredClone(h.reports.find((item) =>
    item.correlationId === "dispatch-idempotent" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  assert.equal(h.work.createCalls, 1);
  assert.equal(h.work.followupCalls, 1);
  assert.equal(h.reports.filter((item) =>
    item.correlationId === "dispatch-idempotent" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED").length, 1);

  const reportCount = h.reports.length;
  h.intake.onPayloadDispatched(structuredClone(request));
  await waitFor(() => h.reports.length === reportCount + 1);

  assert.deepEqual(h.reports.at(-1), original);
  assert.equal(h.work.createCalls, 1);
  assert.equal(h.work.followupCalls, 1);
  assert.ok(h.logs.info.some((message) => message.includes("duplicate active outer dispatch")));
  assert.ok(h.logs.info.some((message) => message.includes("replaying the recorded terminal return")));
  assert.ok(h.logs.error.some((message) => message.includes("correlation conflict rejected")));
});

test("same outer correlation with changed payload, context, or workspace is rejected while reserved sessionId is ignored", async () => {
  const h = createHarness();
  const request = envelope({ id: "dispatch-conflict", text: "authoritative" });
  h.intake.onPayloadDispatched(request);
  await waitFor(() => h.reports.some((item) =>
    item.correlationId === "dispatch-conflict" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const terminal = h.reports.find((item) =>
    item.correlationId === "dispatch-conflict" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED");
  const reportCount = h.reports.length;

  h.intake.onPayloadDispatched(envelope({ id: "dispatch-conflict", text: "changed" }));
  h.intake.onPayloadDispatched(envelope({ id: "dispatch-conflict", text: "authoritative", contextId: terminal.payload.a2a.contextId }));
  h.intake.onPayloadDispatched(envelope({ id: "dispatch-conflict", text: "authoritative", sessionId: "different-session" }));
  h.intake.onPayloadDispatched(envelope({ id: "dispatch-conflict", text: "authoritative", workspace: "/different/workspace" }));

  await waitFor(() => h.reports.length === reportCount + 1);
  assert.deepEqual(h.reports.at(-1), terminal, "a reserved sessionId variant replays the authoritative terminal result");
  assert.equal(h.work.createCalls, 1);
  assert.equal(h.work.followupCalls, 1);
  assert.equal(
    h.logs.error.filter((message) => message.includes("correlation conflict rejected")).length,
    3,
    JSON.stringify(h.logs.error),
  );
});

test("outer dispatch ledger is bounded without evicting active work", () => {
  const registry = new TaskRegistry(20, 1000, 2);
  const origin = target();
  assert.deepEqual(registry.claimDispatch("dispatch-a", "request-a", origin), { kind: "accepted" });
  assert.deepEqual(registry.claimDispatch("dispatch-b", "request-b", origin), { kind: "accepted" });
  assert.deepEqual(registry.claimDispatch("dispatch-c", "request-c", origin), { kind: "capacity-exhausted" });

  registry.completeDispatch("dispatch-a", {
    id: "return-a",
    correlationId: "dispatch-a",
    origin,
    payloadType: "dsh.a2a.task-status-update",
    payload: { a2a: { taskId: "task-a", contextId: "context-a", status: { state: "TASK_STATE_FAILED" } } },
    timestampUtc: "2026-09-01T00:00:00.000Z",
  });
  assert.deepEqual(registry.claimDispatch("dispatch-c", "request-c", origin), { kind: "accepted" });
  assert.deepEqual(registry.claimDispatch("dispatch-a", "request-a", origin), { kind: "capacity-exhausted" });
});

test("max concurrency before context creation returns replayable terminal failure", async () => {
  const h = createHarness({ maxConcurrency: 1 });
  h.registry.begin("busy-task", "busy-context", "payload", "busy-dispatch");
  const request = envelope({ id: "dispatch-at-capacity" });

  h.intake.onPayloadDispatched(request);
  await waitFor(() => h.reports.some((item) => item.correlationId === "dispatch-at-capacity"));
  const failed = h.reports.find((item) => item.correlationId === "dispatch-at-capacity");
  assertTerminalFailure(failed, /max concurrency reached/);
  assert.equal(h.work.createCalls, 0);

  const original = structuredClone(failed);
  const reportCount = h.reports.length;
  h.intake.onPayloadDispatched(structuredClone(request));
  await waitFor(() => h.reports.length === reportCount + 1);
  assert.deepEqual(h.reports.at(-1), original);
});

test("transient runtime-agent creation failure rolls back provisional context and returns replayable terminal failure", async () => {
  const h = createHarness({ createError: new Error("DSH unavailable") });
  const request = envelope({ id: "dispatch-create-failed", sessionId: "ignored-reserved-value" });

  h.intake.onPayloadDispatched(request);
  await waitFor(() => h.reports.some((item) => item.correlationId === "dispatch-create-failed"));
  const failed = h.reports.find((item) => item.correlationId === "dispatch-create-failed");
  assertTerminalFailure(failed, /runtime handle create failed: DSH unavailable/);
  assert.equal(h.contexts.list().length, 0, "the provisional context is rolled back");
  assert.equal(h.work.createCalls, 1);
  assert.equal(h.work.followupCalls, 0);

  const original = structuredClone(failed);
  const reportCount = h.reports.length;
  h.intake.onPayloadDispatched(structuredClone(request));
  await waitFor(() => h.reports.length === reportCount + 1);
  assert.deepEqual(h.reports.at(-1), original);
  assert.equal(h.work.createCalls, 1);
});

test("unexpected accept exception seals the claimed dispatch as terminal failure", async () => {
  const h = createHarness();
  h.registry.activeCount = () => { throw new Error("unexpected registry failure"); };
  const request = envelope({ id: "dispatch-accept-crash" });

  h.intake.onPayloadDispatched(request);
  await waitFor(() => h.reports.some((item) => item.correlationId === "dispatch-accept-crash"));
  const failed = h.reports.find((item) => item.correlationId === "dispatch-accept-crash");
  assertTerminalFailure(failed, /payload accept failed: unexpected registry failure/);

  const original = structuredClone(failed);
  const reportCount = h.reports.length;
  h.intake.onPayloadDispatched(structuredClone(request));
  await waitFor(() => h.reports.length === reportCount + 1);
  assert.deepEqual(h.reports.at(-1), original);
});

test("v2 continuation retains the A2A context and uses a new A2A task ID", async () => {
  const h = createHarness();
  h.intake.onPayloadDispatched(envelope({ id: "dispatch-one" }));
  await waitFor(() => h.reports.some((item) => item.correlationId === "dispatch-one" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const first = h.reports.find((item) => item.correlationId === "dispatch-one" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED");

  h.intake.onPayloadDispatched(envelope({ id: "dispatch-two", contextId: first.payload.a2a.contextId, sessionId: "ignored-reserved-value" }));
  await waitFor(() => h.reports.some((item) => item.correlationId === "dispatch-two" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const second = h.reports.find((item) => item.correlationId === "dispatch-two" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED");

  assert.equal(second.payload.a2a.contextId, first.payload.a2a.contextId);
  assert.notEqual(second.payload.a2a.taskId, first.payload.a2a.taskId);
  assert.equal("sessionId" in second.payload, false);
});

test("non-A2A payload type is rejected before task creation", () => {
  const h = createHarness();
  h.intake.onPayloadDispatched({ ...envelope(), payloadType: "other.message" });
  assert.equal(h.registry.list().length, 0);
  assert.equal(h.reports.length, 0);
});

test("context registry restore is idempotent by A2A context only", () => {
  const h = createHarness();
  const first = h.contexts.restore("context-a");
  assert.equal(h.contexts.restore("context-a"), first);
  h.contexts.restore("context-b");
  assert.equal(h.contexts.get("context-b")?.contextId, "context-b");
});

test("node restart restores persisted A2A context and creates a transient runtime agent", async () => {
  const h = createHarness();
  h.intake.onPayloadDispatched(envelope({
    id: "dispatch-after-restart",
    contextId: "persisted-context",
    sessionId: "reserved-value-is-ignored",
  }));

  await waitFor(() => h.reports.some((item) =>
    item.correlationId === "dispatch-after-restart" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const completed = h.reports.find((item) =>
    item.correlationId === "dispatch-after-restart" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED");

  assert.equal(completed.payload.a2a.contextId, "persisted-context");
  assert.equal("sessionId" in completed.payload, false);
  assert.equal(h.contexts.get("persisted-context")?.contextId, "persisted-context");
  assert.equal(h.work.createCalls, 1, "the node creates a new transient runtime agent");
});

test("node accepts a persisted context without a runtime session", async () => {
  const h = createHarness();
  const request = envelope({
    id: "dispatch-restored-context",
    contextId: "missing-context",
  });
  h.intake.onPayloadDispatched(request);

  await waitFor(() => h.reports.some((item) => item.correlationId === "dispatch-restored-context" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const completed = h.reports.find((item) => item.correlationId === "dispatch-restored-context");
  assert.equal(completed.payload.a2a.contextId, "missing-context");
  assert.equal(h.contexts.get("missing-context")?.contextId, "missing-context");
  assert.equal(h.registry.list().length, 0);
});

test("payload input-required is surfaced as terminal failure and releases the context queue", async () => {
  const h = createHarness({ finishReason: "blocked" });
  h.intake.onPayloadDispatched(envelope({ id: "dispatch-blocked" }));
  await waitFor(() => h.reports.some((item) =>
    item.correlationId === "dispatch-blocked" &&
    item.payload.a2a.status?.state === "TASK_STATE_FAILED"));

  const failed = h.reports.find((item) =>
    item.correlationId === "dispatch-blocked" &&
    item.payload.a2a.status?.state === "TASK_STATE_FAILED");
  assert.match(failed.payload.a2a.status.message.parts[0].text, /do not support resuming a held task/);
  assert.equal(h.registry.list().length, 0);
  const context = h.contexts.get(failed.payload.a2a.contextId);
  assert.equal(context.activeTaskId, null);
  assert.deepEqual(context.queuedTaskIds, []);

  h.intake.onPayloadDispatched(envelope({
    id: "dispatch-after-blocked",
    contextId: failed.payload.a2a.contextId,
    sessionId: "ignored-reserved-value",
  }));
  await waitFor(() => h.reports.some((item) =>
    item.correlationId === "dispatch-after-blocked" &&
    item.payload.a2a.status?.state === "TASK_STATE_FAILED"));
  assert.equal(h.work.followupCalls, 2, "the released context accepts the next ChatPush message");
});

test("reserved sessionId does not alter an existing A2A context", async () => {
  const h = createHarness();
  h.intake.onPayloadDispatched(envelope({ id: "dispatch-trusted-seed" }));
  await waitFor(() => h.reports.some((item) =>
    item.correlationId === "dispatch-trusted-seed" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const seed = h.reports.find((item) =>
    item.correlationId === "dispatch-trusted-seed" &&
    item.payload.a2a.status?.state === "TASK_STATE_COMPLETED");

  h.intake.onPayloadDispatched(envelope({
    id: "dispatch-trusted-followup",
    contextId: seed.payload.a2a.contextId,
    sessionId: "wrong-session",
  }));
  await waitFor(() => h.reports.some((item) => item.correlationId === "dispatch-trusted-followup" && item.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  const completed = h.reports.find((item) => item.correlationId === "dispatch-trusted-followup");
  assert.equal(completed.payload.a2a.contextId, seed.payload.a2a.contextId);
  assert.equal("sessionId" in completed.payload, false);
  assert.equal(h.work.createCalls, 1);
  assert.equal(h.work.followupCalls, 2);
});


test("execution agents mount the configured preset and record its identity before prompting", async () => {
  const h = createHarness();
  h.intake.onPayloadDispatched(envelope({ id: "preset-success" }));
  await waitFor(() => h.reports.some(r => r.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  assert.equal(h.work.resolveCalls, 1);
  assert.equal(h.work.mountCalls, 1);
  assert.equal(h.work.meta.agentPreset, "configured-preset");
  assert.equal(h.work.followupCalls, 1);
});

for (const [name, options, message] of [
  ["missing", { presetMissing: true }, /preset service is unavailable/],
  ["failed mount", { presetError: new Error("preset mount failed") }, /preset mount failed/],
]) test(`a ${name} preset fails the delegation without prompting or reporting completion`, async () => {
  const h = createHarness(options);
  h.intake.onPayloadDispatched(envelope({ id: "preset-failure" }));
  await waitFor(() => h.reports.some(r => r.payload.a2a.status?.state === "TASK_STATE_FAILED"));
  const report = h.reports.find(r => r.payload.a2a.status?.state === "TASK_STATE_FAILED");
  assertTerminalFailure(report, message);
  assert.equal(h.work.followupCalls, 0);
  assert.equal(h.reports.some(r => r.payload.a2a.status?.state === "TASK_STATE_COMPLETED"), false);
});


test("model selection is read when creating an agent, not cached before settings load", async () => {
  const h = createHarness();
  h.work.model = "configured-model";
  h.intake.onPayloadDispatched(envelope({ id: "current-model" }));
  await waitFor(() => h.reports.some(r => r.payload.a2a.status?.state === "TASK_STATE_COMPLETED"));
  assert.deepEqual(h.work.agentOptions, { provider: "test-provider", model: "configured-model" });
});

const explicitExecution = { agentPreset: "ops", provider: "chosen-provider", model: "chosen-model", reasoningEffort: "high" };
const terminalFor = (h, id) => h.reports.find(r => r.correlationId === id && ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED"].includes(r.payload.a2a.status?.state));

test("explicit execution selects preset and exact provider/model/effort before prompting", async () => {
  const h = createHarness();
  h.intake.onPayloadDispatched(envelope({ id: "explicit", execution: explicitExecution }));
  await waitFor(() => terminalFor(h, "explicit"));
  assert.equal(terminalFor(h, "explicit").payload.a2a.status.state, "TASK_STATE_COMPLETED");
  assert.equal(h.work.meta.agentPreset, "ops");
  assert.deepEqual(h.work.agentOptions, { provider: "chosen-provider", model: "chosen-model", reasoningEffort: "high" });
  assert.deepEqual(h.work.selection, h.work.agentOptions);
});

test("unsupported model configuration fails without creating or prompting an agent", async () => {
  const h = createHarness({ modelError: new Error("UNSUPPORTED_REASONING_EFFORT") });
  h.intake.onPayloadDispatched(envelope({ id: "unsupported", execution: explicitExecution }));
  await waitFor(() => terminalFor(h, "unsupported"));
  assertTerminalFailure(terminalFor(h, "unsupported"), /UNSUPPORTED_REASONING_EFFORT/);
  assert.equal(h.work.createCalls, 0);
  assert.equal(h.work.followupCalls, 0);
});

for (const invalid of [null, [], {}, { model: "chosen-model" }, { ...explicitExecution, model: "" }, { ...explicitExecution, model: "has space" }, { ...explicitExecution, reasoningEffort: null }, { ...explicitExecution, extra: true }]) {
  test(`malformed explicit execution is refused: ${JSON.stringify(invalid)}`, async () => {
    const h = assertRejectedBeforeClaim(envelope({ id: "invalid-execution", execution: invalid }));
    assert.ok(h.logs.error.some(message => message.includes("execution")));
    assert.equal(h.work.createCalls, 0);
    assert.equal(h.work.followupCalls, 0);
  });
}

test("execution participates in dispatch identity and is immutable across context continuation", async () => {
  const h = createHarness();
  h.intake.onPayloadDispatched(envelope({ id: "first-explicit", contextId: "fixed-context", execution: explicitExecution }));
  await waitFor(() => terminalFor(h, "first-explicit"));
  h.intake.onPayloadDispatched(envelope({ id: "first-explicit", contextId: "fixed-context", execution: { ...explicitExecution, model: "different" } }));
  assert.ok(h.logs.error.some(message => /correlation conflict/.test(message)));
  for (const [index, execution] of [{ ...explicitExecution, model: "different" }, { ...explicitExecution, agentPreset: "different" }, { ...explicitExecution, reasoningEffort: "low" }].entries()) {
    const id = `changed-${index}`;
    h.intake.onPayloadDispatched(envelope({ id, contextId: "fixed-context", execution }));
    await waitFor(() => terminalFor(h, id));
    assertTerminalFailure(terminalFor(h, id), /execution configuration conflict/, "fixed-context");
  }
  h.intake.onPayloadDispatched(envelope({ id: "same-selection", contextId: "fixed-context", execution: { model: "chosen-model", reasoningEffort: "high", provider: "chosen-provider", agentPreset: "ops" } }));
  await waitFor(() => terminalFor(h, "same-selection"));
  assert.equal(terminalFor(h, "same-selection").payload.a2a.status.state, "TASK_STATE_COMPLETED");
  assert.equal(h.work.createCalls, 1);
  h.intake.onPayloadDispatched(envelope({ id: "omitted-bound-selection", contextId: "fixed-context" }));
  await waitFor(() => terminalFor(h, "omitted-bound-selection"));
  assert.equal(terminalFor(h, "omitted-bound-selection").payload.a2a.status.state, "TASK_STATE_COMPLETED");
  assert.equal(h.work.followupCalls, 3);
});

test("omitted execution uses current defaults once and later continuations keep the original agent", async () => {
  const h = createHarness();
  h.work.model = "default-at-creation";
  h.intake.onPayloadDispatched(envelope({ id: "default-first", contextId: "default-context" }));
  await waitFor(() => terminalFor(h, "default-first"));
  h.work.model = "new-default";
  h.intake.onPayloadDispatched(envelope({ id: "default-second", contextId: "default-context" }));
  await waitFor(() => terminalFor(h, "default-second"));
  assert.equal(h.work.meta.agentPreset, "configured-preset");
  assert.equal(h.work.agentOptions.model, "default-at-creation");
  assert.equal(h.work.createCalls, 1);
  assert.equal(h.work.followupCalls, 2);
});


test("0.1.7 broken preset metadata fails before creating or prompting an agent", async () => {
  const h = createHarness({ presetBroken: "missing declared tool" });
  h.intake.onPayloadDispatched(envelope({ id: "broken-preset" }));
  await waitFor(() => terminalFor(h, "broken-preset"));
  assertTerminalFailure(terminalFor(h, "broken-preset"), /missing declared tool/);
  assert.equal(h.work.createCalls, 0);
  assert.equal(h.work.followupCalls, 0);
});

async function complete(h, id, contextId, text = id) {
  h.intake.onPayloadDispatched(envelope({ id, contextId, text }));
  await waitFor(() => h.reports.some(r => r.correlationId === id && ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED"].includes(r.payload.a2a.status.state)));
  return h.reports.findLast(r => r.correlationId === id);
}

test("durable native identity and SDK history survive runtime recreation without changing defaults", async () => {
  const first = createHarness(); const a = await complete(first, "native-first");
  const context = a.payload.a2a.contextId, native = first.bindings.get(context).nativeSessionId;
  const count = first.handle.agent.session.events.length;
  await complete(first, "native-second", context);
  assert.equal(first.work.createCalls, 1);
  first.intake.onPayloadDispatched(envelope({ id: "native-second", contextId: context, text: "native-second" }));
  assert.equal(first.work.followupCalls, 2, "duplicate stays a replay");
  await first.intake.disposeAll();
  const resumed = createHarness({ root: first.root, durable: first.durable });
  resumed.work.model = "changed-default";
  const b = await complete(resumed, "native-third", context);
  assert.equal(b.payload.a2a.status.state, "TASK_STATE_COMPLETED");
  assert.equal(resumed.work.createCalls, 0);
  assert.equal(resumed.work.resumeCalls, 1);
  assert.equal(resumed.handle.agent.session.id, native);
  assert.equal(resumed.work.agentOptions.model, "startup-model");
  assert.ok(resumed.handle.agent.session.events.length > count);
});

test("real idle eviction releases handles but next input resumes the same native session", async () => {
  const h = createHarness({ maxConcurrency: 1 }); const a = await complete(h, "idle-first");
  const context = a.payload.a2a.contextId, native = h.bindings.get(context).nativeSessionId;
  for (let i = 0; i < 6; i++) h.intake.handles.set(`dummy-${i}`, { agent: { session: { id: `dummy-${i}` } }, dispose: async () => {} });
  await h.intake.enforceIdleCap(); assert.equal(h.intake.handles.has(context), false);
  await complete(h, "idle-second", context);
  assert.equal(h.handle.agent.session.id, native); assert.equal(h.work.createCalls, 1); assert.ok(h.work.resumeCalls >= 2);
});

test("restored binding rejects explicit workspace or execution changes and retains exact native identity", async () => {
  const bound = realpathSync(mkdtempSync(resolve(rootForBindingTests(), 'bound-')));
  const other = realpathSync(mkdtempSync(resolve(rootForBindingTests(), 'other-')));
  const workspaceRegistry = { list: () => [
    { id: 'bound', title: 'Bound', path: bound, async attachSession() {} },
    { id: 'other', title: 'Other', path: other, async attachSession() {} },
  ] };
  const first = createHarness({ workspaceRegistry });
  first.intake.onPayloadDispatched(envelope({ id: 'scope-first', workspace: 'bound', execution: explicitExecution }));
  await waitFor(() => terminalFor(first, 'scope-first'));
  const context = terminalFor(first, 'scope-first').payload.a2a.contextId;
  const native = first.bindings.get(context).nativeSessionId;
  await first.intake.disposeAll();
  const restored = createHarness({ root: first.root, durable: first.durable, workspaceRegistry });
  for (const [id, change] of [['scope-other', { workspace: 'other' }], ['scope-model', { execution: { ...explicitExecution, model: 'different' } }]]) {
    restored.intake.onPayloadDispatched(envelope({ id, contextId: context, ...change }));
    await waitFor(() => terminalFor(restored, id));
    assertTerminalFailure(terminalFor(restored, id), /(?:workspace|execution configuration) conflict/, context);
    assert.equal(restored.bindings.get(context).nativeSessionId, native);
    assert.equal(restored.work.createCalls, 0); assert.equal(restored.work.followupCalls, 0);
  }
  restored.intake.onPayloadDispatched(envelope({ id: 'scope-same', contextId: context, workspace: bound, execution: explicitExecution }));
  await waitFor(() => terminalFor(restored, 'scope-same'));
  assert.equal(terminalFor(restored, 'scope-same').payload.a2a.status.state, 'TASK_STATE_COMPLETED');
  await complete(restored, 'scope-omitted', context);
  assert.equal(restored.handle.agent.session.id, native); assert.equal(restored.work.createCalls, 0); assert.equal(restored.work.resumeCalls, 1);
  assert.equal(restored.work.followupCalls, 2);
});

function rootForBindingTests() { const directory = resolve('.tmp/dsh-binding-scope'); mkdirSync(directory, { recursive: true }); return directory; }

test("deleted cached native session is replaced only after SDK exact not-found then remains stable", async () => {
  const h = createHarness(); const a = await complete(h, "delete-first");
  const context = a.payload.a2a.contextId, old = h.bindings.get(context).nativeSessionId;
  h.durable.delete(old);
  const b = await complete(h, "delete-second", context);
  assert.equal(b.payload.a2a.status.state, "TASK_STATE_COMPLETED");
  const replacement = h.bindings.get(context).nativeSessionId; assert.notEqual(replacement, old);
  assert.equal(h.work.createCalls, 2);
  await complete(h, "delete-third", context); assert.equal(h.bindings.get(context).nativeSessionId, replacement); assert.equal(h.work.createCalls, 2);
});

for (const [label, failure] of [["busy", new SessionAlreadyOwnedError("busy-id")], ["corrupt", new SessionPersistenceCorruptionError("session corruption", { cause: new Error("bad header") })], ["permission", new Error("EACCES")], ["lookalike not-found", Object.assign(new Error("missing"), { name: "SessionPersistenceNotFoundError" })]]) {
  test(`${label} resume failure never replaces a native identity or prompts`, async () => {
    const first = createHarness(); const a = await complete(first, `${label}-first`), context = a.payload.a2a.contextId;
    const native = first.bindings.get(context).nativeSessionId;
    const h = createHarness({ root: first.root, durable: first.durable, resumeError: failure });
    const b = await complete(h, `${label}-second`, context);
    assert.equal(b.payload.a2a.status.state, "TASK_STATE_FAILED"); assert.equal(h.work.createCalls, 0); assert.equal(h.work.followupCalls, 0);
    assert.equal(h.bindings.get(context).nativeSessionId, native); assert.equal(h.bindings.get(context).pendingSessionId, null);
  });
}

test("stat undefined from a malformed catalog must let resume classify corruption, never create", async () => {
  const first = createHarness(); const a = await complete(first, "stat-first"), context = a.payload.a2a.contextId;
  const native = first.bindings.get(context).nativeSessionId;
  const h = createHarness({ root: first.root, durable: new Map(), resumeError: new Error("corrupt catalog") });
  await complete(h, "stat-second", context);
  assert.equal(h.work.createCalls, 0); assert.equal(h.work.followupCalls, 0); assert.equal(h.bindings.get(context).nativeSessionId, native);
});

for (const [label, options] of [["flush listener absent", { flushFalse: true }], ["flush failed", { flushError: new Error("disk failure") }]]) {
  test(`${label} keeps exact pending reservation and executes no input`, async () => {
    const h = createHarness(options); const failed = await complete(h, `${label}-first`), context = failed.payload.a2a.contextId;
    const pending = h.bindings.get(context).pendingSessionId;
    assert.ok(pending); assert.equal(h.bindings.get(context).nativeSessionId, null); assert.equal(h.work.followupCalls, 0);
    const recovered = createHarness({ root: h.root, durable: h.durable });
    await complete(recovered, `${label}-second`, context);
    assert.equal(recovered.bindings.get(context).nativeSessionId, pending, "retry uses the reserved exact identity");
  });
}

test("ready binding commit failure retains pending native identity; a new runtime resumes it without another create", async () => {
  const h = createHarness();
  const original = h.bindings.save.bind(h.bindings); let writes = 0;
  h.bindings.save = (value) => { if (++writes === 2) throw new Error("commit disk failure"); original(value); };
  const failed = await complete(h, "commit-first"), context = failed.payload.a2a.contextId;
  const pending = h.bindings.get(context).pendingSessionId;
  assert.equal(h.work.followupCalls, 0); assert.ok(h.durable.has(pending));
  const recovered = createHarness({ root: h.root, durable: h.durable }); await complete(recovered, "commit-second", context);
  assert.equal(recovered.work.createCalls, 0); assert.equal(recovered.bindings.get(context).nativeSessionId, pending);
});

test("concurrent same-context initialization reserves and creates one native session", async () => {
  const h = createHarness(); h.contexts.restore("parallel", {});
  const handles = await Promise.all([h.intake.acquireSessionHandle("parallel", "/tmp"), h.intake.acquireSessionHandle("parallel", "/tmp")]);
  assert.equal(handles[0], handles[1]); assert.equal(h.work.createCalls, 1); assert.equal(h.work.followupCalls, 0);
});

test("sidecar rejects malformed shape, execution, selection and cross-context native aliases", () => {
  const h = createHarness();
  const good = { contextId: "a", nativeSessionId: "native-a", pendingSessionId: null, cwd: "/tmp", preset: "preset", selection: { provider: "p", model: "m" } };
  h.bindings.save(good);
  assert.throws(() => h.bindings.save({ ...good, contextId: "b" }), /native-id-reused/);
  for (const bad of [ { ...good, unexpected: true }, { ...good, execution: {} }, { ...good, selection: { provider: "p", model: "m", reasoningEffort: 2 } }, { ...good, pendingSessionId: good.nativeSessionId } ])
    assert.throws(() => h.bindings.save(bad), /binding-invalid/);
  const path = join(h.root, "contexts.json"), state = JSON.parse(readFileSync(path, "utf8"));
  state.unexpected = true; writeFileSync(path, JSON.stringify(state));
  assert.throws(() => createHarness({ root: h.root }), /store-invalid/);
});

test("atomic sidecar write failure does not overwrite ready ID or create a replacement", async () => {
  const first = createHarness(); const a = await complete(first, "atomic-first"), context = a.payload.a2a.contextId;
  const native = first.bindings.get(context).nativeSessionId; first.durable.delete(native);
  const h = createHarness({ root: first.root, durable: first.durable, bindingWrite: () => { throw new Error("write denied"); } });
  const failed = await complete(h, "atomic-second", context);
  assert.equal(failed.payload.a2a.status.state, "TASK_STATE_FAILED"); assert.equal(h.work.createCalls, 0); assert.equal(h.work.followupCalls, 0);
  const disk = new RuntimeContextStore(join(h.root, "contexts.json"), { hubUrl: "http://fixture", nodeId: "1", profile: "/fixture-profile" });
  assert.equal(disk.get(context).nativeSessionId, native); assert.equal(disk.get(context).pendingSessionId, null);
  assert.throws(() => h.bindings.get(context), /store-write-failed/, "uncertain writes require reload, not another random reservation");
});

test("one sidecar serializes distinct context writes and refuses wrong profile scope", async () => {
  const h = createHarness();
  const record = (id) => ({ contextId: id, nativeSessionId: `native-${id}`, pendingSessionId: null, cwd: "/tmp", preset: "preset", selection: { provider: "p", model: "m" } });
  await Promise.all([Promise.resolve().then(() => h.bindings.save(record("a"))), Promise.resolve().then(() => h.bindings.save(record("b")))]);
  const same = new RuntimeContextStore(join(h.root, "contexts.json"), { hubUrl: "http://fixture", nodeId: "1", profile: "/fixture-profile" });
  assert.equal(same.get("a").nativeSessionId, "native-a"); assert.equal(same.get("b").nativeSessionId, "native-b");
  assert.throws(() => new RuntimeContextStore(join(h.root, "contexts.json"), { hubUrl: "http://fixture", nodeId: "1", profile: "/different-profile" }), /wrong-scope/);
});

test("cached native replacement is attached to the exact original workspace before ready commit and prompt", async () => {
  const attached = [];
  mkdirSync(resolve(".tmp/dsh-conversation-continuity-20261002"), { recursive: true });
  const path = mkdtempSync(resolve(".tmp/dsh-conversation-continuity-20261002/workspace-"));
  const target = { id: "dev", title: "dev", path, async attachSession(id) { attached.push(id); } };
  const workspaceRegistry = { get: id => id === "dev" ? target : undefined, list: () => [target], resolveByPath: async p => p === path ? target : undefined };
  const h = createHarness({ workspaceRegistry });
  h.intake.onPayloadDispatched(envelope({ id: "workspace-first", workspace: "dev" }));
  await waitFor(() => h.reports.some(r => r.payload.a2a.status.state === "TASK_STATE_COMPLETED"));
  const context = h.reports.at(-1).payload.a2a.contextId, old = h.bindings.get(context).nativeSessionId;
  assert.equal(h.bindings.get(context).workspace, path); assert.ok(attached.includes(old));
  h.durable.delete(old);
  h.intake.onPayloadDispatched(envelope({ id: "workspace-second", contextId: context, workspace: "dev" }));
  await waitFor(() => h.reports.some(r => r.correlationId === "workspace-second" && r.payload.a2a.status.state === "TASK_STATE_COMPLETED"));
  const current = h.bindings.get(context).nativeSessionId;
  assert.notEqual(current, old); assert.ok(attached.includes(current)); assert.equal(h.work.meta.cwd, path);
});


test("restart replays original question dispatch and accepted response without native execution", async()=>{
 const h=createHarness();let finish;let waits=0;h.handle.agent.whenIdle=()=>++waits===1?Promise.resolve():new Promise(resolve=>{finish=resolve;});
 const original=envelope({id:"question-restart"});h.intake.onPayloadDispatched(original);
 await waitFor(()=>h.work.followupCalls===1);
 const working=h.reports.find(r=>r.payload.a2a.status.state==="TASK_STATE_WORKING").payload.a2a;
 const controller=new AbortController();const pending=h.intake.captureQuestion(working.contextId,{agent:h.handle.agent,signal:controller.signal,questions:[{id:"q",question:"Question?"}]});
 await waitFor(()=>h.reports.some(r=>r.payload.a2a.status.state==="TASK_STATE_INPUT_REQUIRED"));
 const q=h.reports.at(-1).payload.a2a.metadata.sunsetDelegation.interaction;
 const response={id:randomUUID(),target:target(),payloadType:"dsh.a2a.message",payload:{dsh:{},a2a:{role:"ROLE_USER",messageId:randomUUID(),taskId:working.taskId,contextId:working.contextId,parts:[{data:{answers:{q:{values:[],text:"answer"}}}}],metadata:{sunsetDelegation:{version:1,interactionId:q.id,responseId:randomUUID()}}}}};
 h.intake.onPayloadDispatched(response);await pending;const before=h.reports.length;h.intake.onPayloadDispatched(response);await new Promise(r=>setTimeout(r,10));assert.equal(h.reports.length,before);assert.equal(h.registry.get(working.taskId).state,"input-required");
 const restored=createHarness({root:h.root,durable:h.durable});restored.intake.onPayloadDispatched(original);restored.intake.onPayloadDispatched(response);
 await waitFor(()=>restored.reports.length===2);for(const report of restored.reports){assert.equal(report.payload.a2a.taskId,working.taskId);assert.equal(report.payload.a2a.status.state,"TASK_STATE_FAILED");}
 assert.equal(restored.work.createCalls,0);assert.equal(restored.work.resumeCalls,0);assert.equal(restored.work.followupCalls,0);
 finish();await waitFor(()=>h.reports.some(r=>r.payload.a2a.status.state==="TASK_STATE_COMPLETED"));await h.intake.disposeAll();await restored.intake.disposeAll();
});
