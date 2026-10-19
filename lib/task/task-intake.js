import { QuestionJournal, question, answer, readResponse } from "./user-questions.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { SessionPersistenceNotFoundError } from "@deepseek-ai/dsh-session-persistence";
import { Message, TaskState as A2aTaskState, TaskStatusUpdateEvent } from "@a2a-js/sdk";
import { SessionId } from "@deepseek-ai/dsh-session";
import { createUserMessage, ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { DSH_A2A_PAYLOAD_TYPES, readDshA2APayload, readExecution } from "../protocol.js";
import { errorMessage } from "../connection/hub-connection.js";
import { isTerminalState } from "./task-registry.js";
import { summarizeOutcome } from "./task-completion.js";
import { resolveWorkspace } from "./workspace.js";
const STATUS_REPORTS = { FAILED: "failed" };
function contextIdOf(value) {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}
/** Stable semantic request encoding; timestamp/id are deliberately excluded. */
function canonicalRequestSignature(envelope) {
    const normalize = (value) => {
        if (Array.isArray(value))
            return value.map(normalize);
        if (value && typeof value === "object") {
            return Object.fromEntries(Object.entries(value)
                .filter(([, item]) => item !== undefined)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([key, item]) => [key, normalize(item)]));
        }
        return value;
    };
    return JSON.stringify(normalize({
        toNodeId: envelope.toNodeId,
        correlationId: envelope.correlationId ?? null,
        payloadType: envelope.payloadType,
        // sessionId is intentionally excluded. It is a reserved DSH extension
        // field with no current behavior, so changing it cannot make a duplicate
        // ClusterLink dispatch conflict with its authoritative request.
        payload: {
            dsh: envelope.payload.dsh,
            a2a: envelope.payload.a2a,
        },
    }));
}
/** Official A2A TaskStatusUpdateEvent wire JSON built through the official SDK serializer. */
function statusUpdateEventJson(taskId, contextId, state, messageText) {
    const a2aState = {
        submitted: A2aTaskState.TASK_STATE_SUBMITTED,
        working: A2aTaskState.TASK_STATE_WORKING,
        completed: A2aTaskState.TASK_STATE_COMPLETED,
        failed: A2aTaskState.TASK_STATE_FAILED,
        canceled: A2aTaskState.TASK_STATE_CANCELED,
        rejected: A2aTaskState.TASK_STATE_REJECTED,
        "input-required": A2aTaskState.TASK_STATE_INPUT_REQUIRED,
        "auth-required": A2aTaskState.TASK_STATE_AUTH_REQUIRED,
    }[state];
    // Terminal/blocking states carry the surfaced text in status.message so the
    // server can persist an Agent reply (completed) or a failure reason (failed /
    // input-required). Per A2A, a message requires an id: the server no longer
    // fabricates one, so a status.message without messageId is rejected. The id
    // is unique per emission (taskId:state:uuid), never derived from DSH private
    // session ids. Non-terminal states (working/submitted) carry no message.
    const status = { state: a2aState };
    if (messageText) {
        status.message = {
            role: "ROLE_AGENT",
            messageId: `${taskId}:${state}:${randomUUID()}`,
            parts: [{ text: messageText }],
        };
    }
    return TaskStatusUpdateEvent.toJSON(TaskStatusUpdateEvent.fromJSON({ taskId, contextId, status }));
}
export class TaskIntake {
    ctx;
    config;
    registry;
    contexts;
    hub;
    relay;
    log;
    counters;
    bindings;
    /** Live agent handles keyed by A2A contextId. */
    questions;
    pendingQuestions = new Map();
    continuationWaits = new Map();
    handles = new Map();
    acquiring = new Map();
    /** Runtime agent ids are callback-routing details only; never persisted. */
    contextByRuntimeAgentId = new Map();
    /** Per-context turn FIFO: prompts into one conversation never interleave. */
    sessionQueues = new Map();
    /** Next prompt per queued task (the context FIFO only carries task ids). */
    pendingTurns = new Map();
    constructor(ctx, config, registry, contexts, hub, relay, log, counters, bindings) {
        this.ctx = ctx;
        this.config = config;
        this.registry = registry;
        this.contexts = contexts;
        this.hub = hub;
        this.relay = relay;
        this.log = log;
        this.counters = counters;
        this.bindings = bindings;
        this.questions = new QuestionJournal(config.contextBindingsFile + ".interactions.json");
    }
    onPayloadDispatched(envelope) {
        const correlationId = contextIdOf(envelope?.id);
        if (envelope?.payloadType !== DSH_A2A_PAYLOAD_TYPES.message || !correlationId) {
            this.log.warn("intake", "invalid dsh.a2a.message payload");
            return;
        }
        let message;
        let payload;
        try {
            payload = readDshA2APayload(envelope.payload);
            if (payload.a2a.metadata) {
                void this.respondToQuestion(envelope, payload).catch(error => this.rejectQuestionResponse(envelope, payload, error));
                return;
            }
            message = Message.fromJSON(payload.a2a);
        }
        catch (error) {
            this.log.error("intake", `invalid A2A message (dispatchId=${envelope.id}): ${errorMessage(error)}`);
            return;
        }
        const prompt = message.parts
            .map((part) => (part.content?.$case === "text" ? part.content.value : ""))
            .join("")
            .trim();
        if (prompt.length === 0) {
            this.log.warn("intake", `a2a message without text parts (dispatchId=${envelope.id})`);
            return;
        }
        this.log.info("intake", `dispatch ${envelope.id} contextId=${JSON.stringify(contextIdOf(message.contextId))} workspaceHint=${JSON.stringify(payload.dsh?.workspace ?? null)}`);
        let durable;
        try {
            durable = this.questions.reserve(correlationId, canonicalRequestSignature(envelope));
        }
        catch (error) {
            this.log.error("intake", `outer dispatch correlation conflict rejected: ${correlationId}: ${errorMessage(error)}`, correlationId);
            return;
        }
        if (durable.duplicate && !this.registry.dispatchState(correlationId)) {
            if (durable.event)
                void this.hub.reportPayload({ id: randomUUID(), toNodeId: "server", correlationId, payloadType: DSH_A2A_PAYLOAD_TYPES.taskStatusUpdate, payload: { a2a: durable.event }, timestampUtc: new Date().toISOString() }).catch(error => this.log.error("intake", `durable replay failed: ${errorMessage(error)}`));
            else
                this.log.error("intake", "Previous dispatch admission was interrupted; refusing to execute it again", correlationId);
            return;
        }
        const claim = this.registry.claimDispatch(correlationId, canonicalRequestSignature(envelope));
        if (claim.kind === "duplicate-active") {
            this.log.info("intake", `duplicate active outer dispatch ${correlationId} ignored; original task remains authoritative`, claim.taskId ?? correlationId);
            return;
        }
        if (claim.kind === "duplicate-terminal") {
            this.log.info("intake", `duplicate terminal outer dispatch ${correlationId}; replaying the recorded terminal return`, correlationId);
            void this.hub.reportPayload(claim.terminalEnvelope).catch((error) => {
                this.log.error("intake", `terminal replay failed: ${errorMessage(error)}`, correlationId);
            });
            return;
        }
        if (claim.kind === "conflict") {
            // A wire-level terminal report under this correlation would be
            // indistinguishable from the original request's outcome. Reject loudly
            // in node logs and preserve the original active/terminal result.
            this.log.error("intake", `outer dispatch correlation conflict rejected: ${correlationId} was reused with different request data`, correlationId);
            return;
        }
        if (claim.kind === "capacity-exhausted") {
            this.log.error("intake", `outer dispatch ${correlationId} rejected: idempotency ledger is full of active entries`, correlationId);
            return;
        }
        const request = {
            channel: "payload",
            requestedTaskId: contextIdOf(message.taskId),
            generateTaskId: true,
            prompt,
            contextId: contextIdOf(message.contextId),
            workspaceHint: payload.dsh?.workspace,
            execution: payload.dsh?.execution,
            correlationId,
        };
        void this.accept(request).catch(async (error) => {
            const detail = errorMessage(error).slice(0, 300);
            this.log.error("intake", `payload accept crashed: ${detail}`, envelope.id);
            try {
                // An accepted outer dispatch must never remain permanently active.
                // The reply carries the A2A context only. The reserved payload
                // sessionId field is never used as recovery state.
                await this.reportWith(request.requestedTaskId ?? "(unresolved)", request.contextId, { kind: STATUS_REPORTS.FAILED, message: `payload accept failed: ${detail}` }, correlationId);
            }
            catch (reportError) {
                // If the original path already sealed a terminal envelope, preserve it
                // instead of attempting to replace the authoritative outcome.
                this.log.error("intake", `payload accept failure could not be reported: ${errorMessage(reportError)}`, envelope.id);
            }
        });
    }
    // ------------------------------------------------------------------
    // ID resolution (normative A2A rules + frozen DSH policy)
    // ------------------------------------------------------------------
    async accept(request) {
        const { channel, requestedTaskId, prompt } = request;
        if (request.execution !== undefined)
            request.execution = readExecution(request.execution);
        if (this.registry.activeCount() >= this.config.maxConcurrency) {
            this.log.warn("intake", `max concurrency (${this.config.maxConcurrency}) reached; rejecting ${requestedTaskId ?? "(new)"}`, requestedTaskId);
            await this.reportWith(requestedTaskId ?? "unknown", request.contextId, { kind: STATUS_REPORTS.FAILED, message: `max concurrency reached (${this.config.maxConcurrency})` }, request.correlationId);
            return;
        }
        // No taskId on the A2A channel: either continue an existing context with
        // a new server-generated task, or start a brand-new conversation.
        if (requestedTaskId === undefined) {
            if (request.contextId && !this.contexts.has(request.contextId)) {
                // Restore the A2A identity; acquireSessionHandle resolves the private durable native binding.
                // The reserved payload.sessionId never controls recovery.
                const saved = this.bindings.get(request.contextId);
                this.contexts.restore(request.contextId, {
                    resolved: saved?.workspace ?? saved?.cwd,
                    hint: saved ? saved.workspaceHint : typeof request.workspaceHint === "string" ? request.workspaceHint : undefined,
                }, saved ? saved.execution : request.execution);
            }
            if (request.contextId) {
                const record = this.contexts.get(request.contextId);
                if (!record)
                    return;
                const conflict = await this.checkBindingConflicts(record, request);
                if (conflict) {
                    this.log.warn("intake", `a2a message rejected: ${conflict}`, request.contextId);
                    await this.reportWith("(unresolved)", request.contextId, { kind: STATUS_REPORTS.FAILED, message: conflict }, request.correlationId);
                    return;
                }
                const taskId = randomUUID();
                this.log.info("intake", `a2a continues conversation ${request.contextId} with new task ${taskId}`, taskId);
                this.beginAndQueue(taskId, request.contextId, channel, prompt, request.correlationId);
                return;
            }
            return this.startNewContextTask(channel, randomUUID(), request);
        }
        // A live task record is referenced directly.
        const liveRecord = this.registry.get(requestedTaskId);
        if (liveRecord) {
            const contextRecord = this.contexts.get(liveRecord.contextId);
            if (!contextRecord) {
                this.log.error("intake", `task ${requestedTaskId} references missing context ${liveRecord.contextId}; rejecting`, requestedTaskId);
                await this.reportWith(requestedTaskId, liveRecord.contextId, { kind: STATUS_REPORTS.FAILED, message: "task context unavailable" }, request.correlationId);
                return;
            }
            if (request.contextId && request.contextId !== liveRecord.contextId) {
                this.log.warn("intake", `${channel} task ${requestedTaskId} rejected: contextId ${request.contextId} does not match the referenced task context ${liveRecord.contextId}`, requestedTaskId);
                await this.reportWith(requestedTaskId, request.contextId, { kind: STATUS_REPORTS.FAILED, message: "contextId does not match the referenced task" }, request.correlationId);
                return;
            }
            const conflict = await this.checkBindingConflicts(contextRecord, request);
            if (conflict) {
                this.log.warn("intake", `${channel} task ${requestedTaskId} rejected: ${conflict}`, requestedTaskId);
                await this.reportWith(requestedTaskId, liveRecord.contextId, { kind: STATUS_REPORTS.FAILED, message: conflict }, request.correlationId);
                return;
            }
            if (!isTerminalState(liveRecord.state)) {
                this.log.warn("intake", `task ${requestedTaskId} is ${liveRecord.state}; rejecting concurrent message`, requestedTaskId);
                await this.reportWith(requestedTaskId, liveRecord.contextId, { kind: STATUS_REPORTS.FAILED, message: `task is ${liveRecord.state}` }, request.correlationId);
                return;
            }
            // Terminal live record: reject on the coordinator channel; on the A2A
            // channel the conversation continues with a NEW server-generated task.
            if (!request.generateTaskId) {
                this.log.warn("intake", `task ${requestedTaskId} is terminal (${liveRecord.state}); send its contextId ${liveRecord.contextId} to start a new task`, requestedTaskId);
                await this.reportWith(requestedTaskId, liveRecord.contextId, { kind: STATUS_REPORTS.FAILED, message: `task is ${liveRecord.state}; use its contextId to start a new task` }, request.correlationId);
                return;
            }
            const taskId = randomUUID();
            this.log.info("intake", `${channel} continues conversation ${liveRecord.contextId} with new task ${taskId}`, taskId);
            this.beginAndQueue(taskId, liveRecord.contextId, channel, prompt, request.correlationId);
            return;
        }
        // Normative rule: a provided taskId MUST reference an existing task.
        const knownTaskContext = this.registry.knownContextOf(requestedTaskId);
        if (knownTaskContext === undefined) {
            if (!request.generateTaskId) {
                // The coordinator owns taskId assignment; an unknown
                // id starts a new task under the coordinator-provided identity.
                return this.startNewContextTask(channel, requestedTaskId, request);
            }
            // A2A: unknown taskId is TaskNotFoundError — no replacement task,
            // session, or context may be created.
            this.log.warn("intake", `a2a message references unknown taskId ${requestedTaskId}; rejecting (task not found)`, requestedTaskId);
            await this.reportWith(requestedTaskId, request.contextId, { kind: STATUS_REPORTS.FAILED, message: "task not found" }, request.correlationId);
            return;
        }
        // The referenced task is terminal (its live record was already removed);
        // the bounded context memory still resolves it. A contradicting explicit
        // contextId MUST be rejected with zero side effects.
        const contextRecord = this.contexts.get(knownTaskContext);
        if (!contextRecord) {
            this.log.error("intake", `task ${requestedTaskId} references missing context ${knownTaskContext}; rejecting`, requestedTaskId);
            await this.reportWith(requestedTaskId, knownTaskContext, { kind: STATUS_REPORTS.FAILED, message: "task context unavailable" }, request.correlationId);
            return;
        }
        if (request.contextId && request.contextId !== knownTaskContext) {
            this.log.warn("intake", `${channel} task ${requestedTaskId} rejected: contextId ${request.contextId} does not match the referenced task context ${knownTaskContext}`, requestedTaskId);
            await this.reportWith(requestedTaskId, request.contextId, { kind: STATUS_REPORTS.FAILED, message: "contextId does not match the referenced task" }, request.correlationId);
            return;
        }
        const conflict = await this.checkBindingConflicts(contextRecord, request);
        if (conflict) {
            this.log.warn("intake", `${channel} task ${requestedTaskId} rejected: ${conflict}`, requestedTaskId);
            await this.reportWith(requestedTaskId, knownTaskContext, { kind: STATUS_REPORTS.FAILED, message: conflict }, request.correlationId);
            return;
        }
        if (!request.generateTaskId) {
            this.log.warn("intake", `task ${requestedTaskId} already finished; send its contextId ${knownTaskContext} to start a new task`, requestedTaskId);
            await this.reportWith(requestedTaskId, knownTaskContext, { kind: STATUS_REPORTS.FAILED, message: `task already finished; use its contextId to start a new task` }, request.correlationId);
            return;
        }
        const taskId = randomUUID();
        this.log.info("intake", `${channel} continues conversation ${knownTaskContext} with new task ${taskId}`, taskId);
        this.beginAndQueue(taskId, knownTaskContext, channel, prompt, request.correlationId);
    }
    /** First contact (or a context-less dispatch): create context + task. */
    async startNewContextTask(channel, taskId, request) {
        // Server-owned context policy: an explicit but unknown contextId cannot be
        // accepted and MUST NOT be replaced by a generated one.
        if (request.contextId && !this.contexts.has(request.contextId)) {
            this.log.warn("intake", `${channel} task ${taskId} rejected: unknown contextId ${request.contextId}`, taskId);
            await this.reportWith(taskId, request.contextId, { kind: STATUS_REPORTS.FAILED, message: "unknown contextId" }, request.correlationId);
            return;
        }
        // Known contextId + new task reuses its A2A identity and durable native session.
        if (request.contextId) {
            const existing = this.contexts.get(request.contextId);
            if (!existing)
                return;
            const knownConflict = await this.checkBindingConflicts(existing, request);
            if (knownConflict) {
                this.log.warn("intake", `${channel} task ${taskId} rejected: ${knownConflict}`, taskId);
                await this.reportWith(taskId, request.contextId, { kind: STATUS_REPORTS.FAILED, message: knownConflict }, request.correlationId);
                return;
            }
            this.log.info("intake", `${channel} continues known context ${request.contextId} with new task ${taskId}`, taskId);
            this.beginAndQueue(taskId, request.contextId, channel, request.prompt, request.correlationId);
            return;
        }
        const workspace = await resolveWorkspace(this.ctx, this.config, request.workspaceHint, this.log);
        const cwd = workspace.path;
        if (workspace)
            this.log.info("intake", `task ${taskId} -> workspace ${workspace.path}`, taskId);
        // Provisional context record; rolled back if a transient runtime handle
        // cannot be created. Its runtime id never leaves this process.
        const record = this.contexts.create(request.contextId ?? randomUUID(), { resolved: workspace?.path, hint: typeof request.workspaceHint === "string" ? request.workspaceHint : undefined }, request.execution);
        const contextId = record.contextId;
        this.log.info("intake", `creating context ${contextId}${request.contextId ? "" : " (generated)"}`, taskId);
        try {
            const handle = await this.acquireSessionHandle(contextId, cwd);
            this.log.info("intake", `context ${contextId} started with its durable native binding`, taskId);
        }
        catch (error) {
            this.contexts.delete(contextId);
            this.counters.failedTasks++;
            const detail = errorMessage(error).slice(0, 300);
            this.log.error("intake", `runtime handle create failed for context ${contextId}: ${detail}`, taskId);
            await this.reportWith(taskId, contextId, { kind: STATUS_REPORTS.FAILED, message: `runtime handle create failed: ${detail}` }, request.correlationId);
            return;
        }
        this.beginAndQueue(taskId, contextId, channel, request.prompt, request.correlationId);
    }
    /** Shared tail: register the task record, announce it, and queue its turn. */
    beginAndQueue(taskId, contextId, channel, prompt, correlationId) {
        this.registry.bindDispatch(correlationId, taskId, contextId);
        this.registry.begin(taskId, contextId, channel, correlationId);
        this.questions.start(taskId, contextId, correlationId);
        void this.emitStatus(taskId, "submitted");
        this.contexts.enqueueTask(contextId, taskId);
        this.pendingTurns.set(taskId, prompt);
        this.pump(contextId);
    }
    /** Workspace binding checks against an existing context. */
    async checkBindingConflicts(record, request) {
        if (request.execution !== undefined && JSON.stringify(record.execution) !== JSON.stringify(request.execution))
            return "execution configuration conflict: start a new context to change preset, model or reasoning effort";
        if (typeof request.workspaceHint === "string") {
            const requested = await resolveWorkspace(this.ctx, this.config, request.workspaceHint, this.log);
            const bound = record.workspace ?? (await resolveWorkspace(this.ctx, this.config, record.workspaceHint, this.log)).path;
            if (requested.path !== bound)
                return "workspace conflict: start a new context to change workspace";
        }
        return undefined;
    }
    // ------------------------------------------------------------------
    // Per-context serialized execution
    // ------------------------------------------------------------------
    /** Start the next queued turn unless a task is still active in the context. */
    pump(contextId) {
        const record = this.contexts.get(contextId);
        if (!record || record.activeTaskId)
            return;
        let head = record.queuedTaskIds.shift();
        while (head && !this.registry.get(head))
            head = record.queuedTaskIds.shift();
        if (!head)
            return;
        try {
            this.registry.transition(head, "working");
        }
        catch (error) {
            this.log.error("intake", `task ${head} cannot enter working: ${errorMessage(error)}`, head);
            return;
        }
        this.contexts.setActiveTask(contextId, head);
        void this.emitStatus(head, "working");
        const prompt = this.pendingTurns.get(head) ?? "";
        this.pendingTurns.delete(head);
        void this.executeTurn(contextId, head, prompt);
    }
    enqueueRun(contextId, taskId, prompt) {
        const prev = this.sessionQueues.get(contextId) ?? Promise.resolve();
        const next = prev.then(() => this.executeTurn(contextId, taskId, prompt));
        this.sessionQueues.set(contextId, next);
        void next.finally(() => {
            if (this.sessionQueues.get(contextId) === next)
                this.sessionQueues.delete(contextId);
        });
    }
    async executeTurn(contextId, taskId, prompt) {
        const record = this.registry.get(taskId);
        const context = this.contexts.get(contextId);
        if (!record || !context)
            return;
        try {
            // The workspace hint is only resolved in startNewContextTask (first
            // contact, no contextId). A continuing dispatch carries a contextId, and
            // after a restart the context is restored with the immutable hint but no
            // resolved workspace — so the session would otherwise land in the default
            // workspace ("未分组"). Resolve the hint once here, cache the path, and
            // attach the session so it groups under the workspace.
            const workspace = await resolveWorkspace(this.ctx, this.config, context.workspaceHint ?? context.workspace, this.log);
            if (context.workspace && context.workspace !== workspace.path)
                throw new Error("context-binding-workspace-conflict");
            context.workspace = workspace.path;
            const handle = await this.acquireSessionHandle(contextId, workspace.path);
            await workspace.attach(handle.agent.session.id);
            const { agent } = handle;
            await agent.whenIdle();
            const firstSeq = agent.session.seq;
            agent.followup(createUserMessage({ content: [{ type: "text", text: prompt }], source: { kind: "user" } }));
            await agent.whenIdle();
            if (!await this.ctx.sessions.flush(agent.session))
                throw new Error("native-session-persistence-unavailable");
            const outcome = summarizeOutcome(agent.session.snapshotEvents(), firstSeq);
            if (outcome.finishReason === "blocked") {
                // ClusterLink payload dispatches are one-shot ChatPush messages. A
                // later message has a new outer correlation and no prior taskId, so an
                // input-required hold could never be resumed and would deadlock the
                // context queue. Surface it as a terminal failure and release the
                // context; interactive transports may introduce held-task semantics at
                // their own boundary in the future.
                this.settle(taskId, "failed", undefined, "input-required-unsupported", "agent requested additional input, but ClusterLink payload messages do not support resuming a held task");
                return;
            }
            const state = outcome.finishReason === "completed" ? "completed" : "failed";
            this.settle(taskId, state, outcome.text, outcome.errorCode, outcome.errorMessage);
        }
        catch (error) {
            const detail = errorMessage(error).slice(0, 300);
            this.log.error("intake", `task ${taskId} crashed: ${detail}`, taskId);
            this.settle(taskId, "failed", undefined, "execution-error", detail);
        }
        finally {
            const latest = this.registry.get(taskId);
            if (!latest || isTerminalState(latest.state)) {
                // Terminal records leave the live map (bounded); the context memory
                // keeps taskId -> contextId for later inference. input-required tasks
                // stay live and keep holding the conversation.
                if (latest)
                    this.registry.delete(taskId);
                if (context.activeTaskId === taskId) {
                    context.activeTaskId = null;
                    this.pump(contextId);
                }
            }
            void this.enforceIdleCap();
        }
    }
    settle(taskId, state, finalResponse, errorCode, errorMessageText) {
        const source = this.registry.get(taskId)?.source ?? "payload";
        try {
            this.registry.transition(taskId, state);
        }
        catch (error) {
            this.log.error("intake", `task ${taskId} terminal transition failed: ${errorMessage(error)}`, taskId);
            return;
        }
        this.registry.setResult(taskId, { finishReason: state === "completed" ? "completed" : "error", ...(finalResponse ? { finalResponse } : {}), ...(errorCode ? { errorCode } : {}), ...(errorMessageText ? { errorMessage: errorMessageText.slice(0, 300) } : {}) });
        this.registry.archive(taskId, state, finalResponse);
        if (state === "completed")
            this.counters.processedTasks++;
        else
            this.counters.failedTasks++;
        if (state === "completed") {
            // Reply text rides in the official A2A status.message so the server can
            // persist an Agent chat reply from the channel it consumes. The legacy
            // started/completed/failed scheduling events are deprecated for new nodes.
            const text = finalResponse ?? "";
            void this.emitStatus(taskId, state, text);
            this.log.info("intake", `task ${taskId} completed`, taskId);
        }
        else {
            // Terminal failure also carries a status.message per the A2A contract.
            const failureText = errorMessageText?.trim() || `task ${taskId} failed`;
            void this.emitStatus(taskId, state, failureText);
            this.log.warn("intake", `task ${taskId} finished with state=${state}`, taskId);
        }
    }
    /** Announce an A2A state transition as an official TaskStatusUpdateEvent. */
    async emitStatus(taskId, state, messageText) {
        const record = this.registry.get(taskId);
        if (!record)
            return;
        const context = this.contexts.get(record.contextId);
        const envelope = {
            id: randomUUID(),
            toNodeId: "server",
            correlationId: record.correlationId,
            payloadType: DSH_A2A_PAYLOAD_TYPES.taskStatusUpdate,
            payload: {
                a2a: this.questions.event(taskId, statusUpdateEventJson(taskId, record.contextId, state, messageText), state === "input-required", isTerminalState(state)),
            },
            timestampUtc: new Date().toISOString(),
        };
        if (isTerminalState(state)) {
            const wait = this.continuationWaits.get(taskId);
            if (wait)
                clearTimeout(wait.timer);
            this.continuationWaits.delete(taskId);
        }
        if (isTerminalState(state))
            this.registry.completeDispatch(record.correlationId, envelope);
        await this.hub.reportPayload(envelope);
    }
    acquireSessionHandle(contextId, cwd) {
        const pending = this.acquiring.get(contextId);
        if (pending)
            return pending;
        const operation = this.loadSessionHandle(contextId, cwd);
        this.acquiring.set(contextId, operation);
        void operation.finally(() => { if (this.acquiring.get(contextId) === operation)
            this.acquiring.delete(contextId); }).catch(() => { });
        return operation;
    }
    async loadSessionHandle(contextId, cwd) {
        if (!this.ctx.sessionPersistence)
            throw new Error("native-session-persistence-unavailable");
        const context = this.contexts.get(contextId);
        if (!context)
            throw new Error("context-binding-unavailable");
        const existing = this.handles.get(contextId);
        if (existing) {
            const snapshot = await this.ctx.sessionPersistence.stat(existing.agent.session.id);
            if (snapshot) {
                const saved = this.bindings.get(contextId);
                if (!saved || saved.nativeSessionId !== existing.agent.session.id || saved.cwd !== cwd
                    || saved.workspaceHint !== context.workspaceHint || !isDeepStrictEqual(saved.execution, context.execution)
                    || snapshot.header.id !== saved.nativeSessionId || snapshot.header.cwd !== saved.cwd || snapshot.header.agentPreset !== saved.preset)
                    throw new Error("context-binding-native-header-conflict");
                return existing;
            }
            // A deleted native session must not continue through a cached in-memory handle.
            this.handles.delete(contextId);
            this.contextByRuntimeAgentId.delete(existing.agent.session.id);
            await existing.dispose();
        }
        const presets = this.ctx.get("agentPresets");
        if (!presets)
            throw new Error("DSH agent preset service is unavailable; refusing to create an unconfigured execution agent");
        let binding = this.bindings.get(contextId);
        let resolvedPreset;
        if (binding) {
            if (binding.cwd !== cwd || binding.workspaceHint !== context.workspaceHint || !isDeepStrictEqual(binding.execution, context.execution))
                throw new Error("context-binding-workspace-or-execution-conflict");
        }
        else {
            const preset = await presets.resolve(context.execution?.agentPreset);
            resolvedPreset = preset;
            if (preset.broken)
                throw new Error(`DSH agent preset ${preset.id} is unavailable: ${preset.broken}`);
            const modelService = this.ctx.get("agentDefaultModel");
            if (!modelService || typeof modelService.currentSelection !== "function")
                throw new Error("DSH default model service is unavailable");
            let selection = context.execution ? {
                provider: context.execution.provider, model: context.execution.model,
                ...(context.execution.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(context.execution.reasoningEffort) }),
            } : modelService.currentSelection();
            {
                const llm = this.ctx.get("llm");
                if (!llm)
                    throw new Error("DSH model capability service is unavailable");
                const resolved = await llm.resolveCallConfig(selection);
                selection = { provider: resolved.provider, model: resolved.model,
                    ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }) };
            }
            binding = { contextId, nativeSessionId: null, pendingSessionId: randomUUID(), cwd,
                ...(context.workspaceHint ? { workspaceHint: context.workspaceHint } : {}),
                ...(context.workspace ? { workspace: context.workspace } : {}),
                ...(context.execution ? { execution: context.execution } : {}), preset: preset.id, selection };
            // Reserve one exact identity before creation. A restart can finish this reservation without guessing.
            this.bindings.save(binding);
        }
        const preset = resolvedPreset ?? await presets.resolve(binding.preset);
        if (preset.broken || preset.id !== binding.preset)
            throw new Error("context-binding-preset-unavailable");
        const selection = binding.selection;
        const setup = async (agentCtx) => {
            installModelSelection(agentCtx, { current: selection, assembled: void 0 });
            await presets.mount(agentCtx, binding.preset);
            agentCtx.on("session/event", (session, event) => {
                if (this.contextByRuntimeAgentId.get(session.id) !== contextId || event.type !== "step/start")
                    return;
                const task = this.contexts.get(contextId)?.activeTaskId;
                if (task && this.continuationWaits.get(task)?.returned)
                    void this.confirmQuestionContinuation(task);
            });
            agentCtx.on("user-questions/request", async (request) => this.captureQuestion(contextId, request));
        };
        const resume = async (id) => {
            const snapshot = await this.ctx.sessionPersistence.stat(SessionId(id));
            if (snapshot && (snapshot.header.id !== id || snapshot.header.cwd !== binding.cwd || snapshot.header.agentPreset !== binding.preset))
                throw new Error("context-binding-native-header-conflict");
            const resumed = await this.ctx.agents.resume({ resumeSessionId: SessionId(id), agentOptions: selection, setup });
            if (resumed.agent.session.id !== id || resumed.agent.session.header.cwd !== binding.cwd || resumed.agent.session.header.agentPreset !== binding.preset) {
                await resumed.dispose();
                throw new Error("context-binding-native-header-conflict");
            }
            return resumed;
        };
        let handle;
        try {
            if (!binding.pendingSessionId) {
                const id = binding.nativeSessionId;
                try {
                    handle = await resume(id);
                }
                catch (error) {
                    if (!(error instanceof SessionPersistenceNotFoundError) || error.sessionId !== id)
                        throw error;
                    // Only a definite SDK not-found permits replacement. Preserve the old ready ID until commit.
                    binding = { ...binding, pendingSessionId: randomUUID() };
                    this.bindings.save(binding);
                }
            }
            if (!handle) {
                const id = binding.pendingSessionId;
                try {
                    handle = await resume(id);
                }
                catch (error) {
                    if (!(error instanceof SessionPersistenceNotFoundError) || error.sessionId !== id)
                        throw error;
                    handle = await this.ctx.agents.create({ sessionId: SessionId(id), meta: { cwd: binding.cwd, agentPreset: binding.preset }, agentOptions: selection, setup });
                }
                if (handle.agent.session.id !== id)
                    throw new Error("context-binding-native-id-conflict");
                if (!await this.ctx.sessions.flush(handle.agent.session))
                    throw new Error("native-session-persistence-unavailable");
                if (binding.workspace) {
                    const workspace = await resolveWorkspace(this.ctx, this.config, binding.workspace, this.log);
                    if (!workspace || workspace.path !== binding.cwd)
                        throw new Error("context-binding-workspace-unavailable");
                    await workspace.attach(id);
                }
                this.bindings.save({ ...binding, nativeSessionId: id, pendingSessionId: null });
            }
            if (handle.agent.session.id !== (binding.pendingSessionId ?? binding.nativeSessionId))
                throw new Error("context-binding-native-id-conflict");
            this.handles.set(contextId, handle);
            this.contextByRuntimeAgentId.set(handle.agent.session.id, contextId);
            return handle;
        }
        catch (error) {
            if (handle) {
                try {
                    await handle.dispose();
                }
                catch { /* Original provisioning failure remains authoritative. */ }
            }
            throw error;
        }
    }
    /** Used only by EventRelay for transient local callback attribution. */
    contextIdForRuntimeAgent(runtimeAgentId) {
        return this.contextByRuntimeAgentId.get(runtimeAgentId);
    }
    /** Report one task event with the record's A2A contextId echoed. */
    async report(taskId, event) {
        return this.reportWith(taskId, this.registry.knownContextOf(taskId), event);
    }
    async reportWith(taskId, contextId, event, fallbackCorrelationId) {
        const record = this.registry.get(taskId);
        const correlationId = fallbackCorrelationId ?? record?.correlationId;
        if (!correlationId) {
            this.log.warn("intake", `cannot report ${event.kind}: no established DSH task correlation`, taskId);
            return false;
        }
        // The official C# A2A SDK requires a non-empty contextId. Reuse a
        // supplied/generated A2A context when available; otherwise create an
        // opaque response-only context ID. It is never derived from a runtime
        // connection or the reserved payload.sessionId field.
        const reportContextId = contextId ?? randomUUID();
        // Rejection-only IDs make a standards-shaped A2A failure event but are
        // never registered as a task or context and cannot execute any work.
        const reportTaskId = taskId === "unknown" || taskId === "(unresolved)" ? randomUUID() : taskId;
        const envelope = {
            id: randomUUID(),
            toNodeId: "server",
            correlationId,
            payloadType: DSH_A2A_PAYLOAD_TYPES.taskStatusUpdate,
            payload: {
                a2a: this.questions.rejection(reportTaskId, reportContextId, correlationId, (task, context) => statusUpdateEventJson(task, context, "failed", event.message)),
            },
            timestampUtc: new Date().toISOString(),
        };
        this.registry.completeDispatch(correlationId, envelope);
        return this.hub.reportPayload(envelope);
    }
    /** Dispose idle conversation handles beyond the cap, oldest first. */
    async enforceIdleCap() {
        try {
            const keep = Math.max(this.config.maxConcurrency * 3, 6);
            const busy = new Set();
            for (const context of this.contexts.list()) {
                if (context.activeTaskId || context.queuedTaskIds.length > 0)
                    busy.add(context.contextId);
            }
            const disposed = [];
            for (const [contextId, handle] of [...this.handles]) {
                if (busy.has(contextId))
                    continue;
                if (this.handles.size - disposed.length <= keep)
                    break;
                try {
                    if (!await this.ctx.sessions.flush(handle.agent.session))
                        throw new Error("native-session-persistence-unavailable");
                    await handle.dispose();
                }
                catch (error) {
                    this.log.warn("intake", `idle handle persistence/dispose failed: ${errorMessage(error)}`);
                    continue;
                }
                this.handles.delete(contextId);
                this.contextByRuntimeAgentId.delete(handle.agent.session.id);
                disposed.push(contextId);
            }
            for (const contextId of disposed)
                this.log.info("intake", `disposed idle runtime handle for context ${contextId} (cap ${keep})`);
        }
        catch (error) {
            this.log.warn("intake", `idle-cap enforcement failed: ${errorMessage(error)}`);
        }
    }
    async captureQuestion(contextId, native) {
        const context = this.contexts.get(contextId);
        const taskId = context?.activeTaskId;
        const runtimeId = native.agent?.session.id;
        if (!taskId || !runtimeId || this.contextByRuntimeAgentId.get(runtimeId) !== contextId || this.handles.get(contextId)?.agent !== native.agent
            || this.pendingQuestions.has(taskId) || !native.signal || native.signal.aborted)
            throw new Error("question-owner-or-lifetime-invalid");
        const interaction = question(native);
        if (this.continuationWaits.get(taskId)?.returned)
            await this.confirmQuestionContinuation(taskId);
        const handle = randomUUID();
        let rejectPending;
        const promise = new Promise((resolve, reject) => {
            rejectPending = reject;
            this.pendingQuestions.set(taskId, { handle, runtimeAgentId: runtimeId, resolve, reject });
        });
        const abort = () => rejectPending(new Error("ASK_ABORTED"));
        native.signal.addEventListener("abort", abort, { once: true });
        try {
            if (native.signal.aborted)
                abort();
            this.questions.waiting(taskId, interaction);
            this.registry.transition(taskId, "input-required");
            await this.emitStatus(taskId, "input-required");
            const result = await promise;
            // The awaited SDK listener now returns into the original live tool invocation.
            const wait = this.continuationWaits.get(taskId);
            if (wait)
                wait.returned = true;
            return result;
        }
        finally {
            native.signal.removeEventListener("abort", abort);
            if (this.pendingQuestions.get(taskId)?.handle === handle)
                this.pendingQuestions.delete(taskId);
        }
    }
    async respondToQuestion(envelope, payload) {
        const message = payload.a2a;
        const response = readResponse(message);
        const taskId = message.taskId;
        const saved = this.questions.get(taskId);
        if (saved.contextId !== message.contextId)
            throw new Error("question-context-unavailable");
        const prior = saved.responses[response.responseId];
        if (prior) {
            if (JSON.stringify(prior) !== JSON.stringify(response))
                throw new Error("question-response-id-conflict");
            if (saved.terminal && saved.lastEvent)
                await this.hub.reportPayload({ id: randomUUID(), toNodeId: "server", correlationId: saved.correlationId, payloadType: DSH_A2A_PAYLOAD_TYPES.taskStatusUpdate, payload: { a2a: structuredClone(saved.lastEvent) }, timestampUtc: new Date().toISOString() });
            return; // The original Promise was already resolved; duplicate delivery cannot cancel it.
        }
        const live = this.pendingQuestions.get(taskId);
        const record = this.registry.get(taskId);
        if (!live || !record || record.contextId !== message.contextId || this.contextByRuntimeAgentId.get(live.runtimeAgentId) !== record.contextId)
            throw new Error("native-question-not-live");
        const context = this.contexts.get(record.contextId);
        if (!context)
            throw new Error("question-context-unavailable");
        const conflict = await this.checkBindingConflicts(context, { workspaceHint: payload.dsh?.workspace, execution: payload.dsh?.execution });
        if (conflict)
            throw new Error(conflict);
        const entry = this.questions.get(taskId);
        if (!entry.interaction)
            throw new Error("question-missing");
        const native = answer(entry.interaction, response);
        if (this.questions.accept(taskId, response)) {
            const timer = setTimeout(() => { this.continuationWaits.delete(taskId); this.handles.get(record.contextId)?.agent.cancel({ kind: "disposed" }); this.settle(taskId, "failed", undefined, "native-continuation-unconfirmed", "Native answer continuation was not confirmed."); }, 15000);
            this.continuationWaits.set(taskId, { returned: false, timer });
            live.resolve(native);
        }
    }
    async confirmQuestionContinuation(taskId) {
        const wait = this.continuationWaits.get(taskId);
        if (!wait?.returned)
            return;
        clearTimeout(wait.timer);
        this.continuationWaits.delete(taskId);
        this.registry.transition(taskId, "working");
        await this.emitStatus(taskId, "working");
    }
    async rejectQuestionResponse(envelope, payload, error) {
        this.log.error("intake", `question response rejected: ${errorMessage(error)}`);
        try {
            const message = payload.a2a;
            const response = readResponse(message);
            const taskId = message.taskId;
            const entry = this.questions.get(taskId);
            if (entry.contextId !== message.contextId)
                return;
            if (entry.terminal) {
                if (entry.lastEvent && (entry.interaction?.id === response.interactionId || entry.responses[response.responseId] && JSON.stringify(entry.responses[response.responseId]) === JSON.stringify(response)))
                    await this.hub.reportPayload({ id: randomUUID(), toNodeId: "server", correlationId: entry.correlationId, payloadType: DSH_A2A_PAYLOAD_TYPES.taskStatusUpdate, payload: { a2a: structuredClone(entry.lastEvent) }, timestampUtc: new Date().toISOString() });
                return;
            }
            if (entry.interaction?.id !== response.interactionId)
                return;
            // Only a fully bound, structurally valid response may fail the original task.
            answer(entry.interaction, response);
            this.questions.accept(taskId, response);
            this.pendingQuestions.get(taskId)?.reject(new Error("native-answer-rejected"));
            this.handles.get(entry.contextId)?.agent.cancel({ kind: "disposed" });
            this.settle(taskId, "failed", undefined, "native-answer-rejected", "Native answer could not be applied to the original request.");
        }
        catch (rejected) {
            this.log.error("intake", `invalid answer correlation: ${errorMessage(rejected)}`, envelope.id);
        }
    }
    /** Stop and dispose every live conversation handle (plugin unload). */
    async disposeAll() {
        for (const wait of this.continuationWaits.values())
            clearTimeout(wait.timer);
        this.continuationWaits.clear();
        for (const pending of this.pendingQuestions.values())
            pending.reject(new Error("ASK_ABORTED"));
        const handles = [...this.handles.values()];
        this.handles.clear();
        this.contextByRuntimeAgentId.clear();
        for (const handle of handles) {
            try {
                handle.agent.cancel({ kind: "disposed" });
            }
            catch {
                /* ignore */
            }
            try {
                await handle.dispose();
            }
            catch {
                /* ignore */
            }
        }
    }
}
