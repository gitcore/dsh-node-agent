import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
function fail() { throw new Error("invalid-user-question-interaction"); }
function fields(value, required, optional = []) {
    if (!value || typeof value !== "object" || Array.isArray(value) || required.some(k => !Object.hasOwn(value, k)) || Object.keys(value).some(k => !required.includes(k) && !optional.includes(k)))
        fail();
}
function text(value, length = 10000) { if (typeof value !== "string" || !value.trim() || value.length > length)
    fail(); return value; }
function id(value) { const v = text(value, 128); if (v !== v.trim() || /[\x00-\x1f\x7f]/.test(v))
    fail(); return v; }
function guid(value) { const v = text(value); if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) || v.replaceAll("-", "") === "0".repeat(32))
    fail(); return v; }
function bounded(value) {
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > 128 * 1024)
        fail();
    function walk(v, depth) { if (v && typeof v === "object") {
        if (depth > 32)
            fail();
        for (const item of Object.values(v))
            walk(item, depth + 1);
    } }
    walk(value, 1);
}
export function question(native) {
    if (!Array.isArray(native.questions) || native.questions.length === 0)
        fail();
    const seen = new Set();
    const questions = native.questions.map(q => {
        fields(q, ["id", "question"], ["header", "detail", "options", "multiSelect"]); // Intent/auth/approval are unsupported.
        const questionId = id(q.id);
        if (seen.has(questionId))
            fail();
        seen.add(questionId);
        if (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean" || q.options !== undefined && !Array.isArray(q.options))
            fail();
        const labels = new Set();
        const options = (q.options ?? []).map((o, i) => {
            fields(o, ["label"], ["description"]);
            const label = text(o.label);
            if (labels.has(label))
                fail();
            labels.add(label);
            return { id: `option-${i}`, label, ...(o.description === undefined ? {} : { description: text(o.description) }) };
        });
        return { questionId, question: text(q.question), ...(q.header === undefined ? {} : { header: text(q.header, 1000) }), ...(q.detail === undefined ? {} : { detail: text(q.detail) }), options, multiSelect: q.multiSelect ?? false, freeTextAllowed: true };
    });
    const result = { id: randomUUID(), kind: "agent.questions", version: 1, payload: { questions }, responseId: null };
    bounded(result.payload);
    return result;
}
export function readResponse(message) {
    fields(message, ["role", "messageId", "taskId", "contextId", "parts", "metadata"]);
    if (message.role !== "ROLE_USER")
        fail();
    id(message.messageId);
    id(message.taskId);
    id(message.contextId);
    fields(message.metadata, ["sunsetDelegation"]);
    const meta = message.metadata.sunsetDelegation;
    fields(meta, ["version", "interactionId", "responseId"]);
    if (meta.version !== 1)
        fail();
    if (!Array.isArray(message.parts) || message.parts.length !== 1)
        fail();
    const part = message.parts[0];
    fields(part, ["data"]);
    fields(part.data, ["answers"]);
    bounded(part.data);
    return { interactionId: guid(meta.interactionId), responseId: guid(meta.responseId), input: part.data };
}
export function answer(interaction, response) {
    validateInteraction(interaction);
    validateResponse(response);
    if (response.interactionId !== interaction.id)
        fail();
    const values = response.input.answers;
    fields(values, interaction.payload.questions.map(q => q.questionId));
    return { answers: interaction.payload.questions.map(q => {
            const item = values[q.questionId];
            fields(item, ["values"], ["text"]);
            if (!Array.isArray(item.values) || new Set(item.values).size !== item.values.length)
                fail();
            const selected = item.values.map(value => { const option = q.options.find(o => o.id === value); if (!option)
                fail(); return option.label; });
            const custom = item.text === undefined ? undefined : text(item.text);
            if (custom !== undefined && !q.freeTextAllowed)
                fail();
            const count = selected.length + (custom === undefined ? 0 : 1);
            if (count === 0 || !q.multiSelect && count !== 1)
                fail();
            return { id: q.questionId, selected, ...(custom === undefined ? {} : { custom }) };
        }) };
}
/** Durable dispatch identities and answers. Live Promise handles are never reconstructed. */
export class QuestionJournal {
    path;
    entries = {};
    dispatches = {};
    constructor(path) {
        this.path = path;
        if (!existsSync(path))
            return;
        const state = strictJson(readFileSync(path, "utf8"));
        fields(state, ["version", "entries", "dispatches"]);
        // This feature is not deployed. Older journals lack the question history needed
        // to prove answer validity; reject them without inventing or migrating history.
        if (state.version !== 3)
            throw new Error("unsupported-question-journal-version");
        dictionary(state.entries);
        dictionary(state.dispatches);
        const entries = state.entries, dispatches = state.dispatches;
        for (const [key, entry] of Object.entries(entries)) {
            validateEntry(key, entry);
            if (dispatches[entry.correlationId]?.taskId !== key)
                fail();
        }
        for (const [correlation, dispatch] of Object.entries(dispatches)) {
            id(correlation);
            fields(dispatch, ["signature"], ["taskId"]);
            text(dispatch.signature, 1024 * 1024);
            if (Object.hasOwn(dispatch, "taskId") && (typeof dispatch.taskId !== "string" || entries[id(dispatch.taskId)]?.correlationId !== correlation))
                fail();
        }
        // Validate the complete file before publishing any recovery mutation.
        this.entries = entries;
        this.dispatches = dispatches;
        for (const entry of Object.values(this.entries))
            if (!entry.terminal) {
                this.event(entry.taskId, { taskId: entry.taskId, contextId: entry.contextId, status: { state: "TASK_STATE_FAILED", message: { role: "ROLE_AGENT", messageId: randomUUID(), parts: [{ text: "Native question/execution was interrupted by restart and cannot resume." }] } } }, false, true);
            }
    }
    reserve(correlation, signature) {
        const existing = this.dispatches[correlation];
        if (existing) {
            if (existing.signature !== signature)
                fail();
            return { duplicate: true, ...(existing.taskId && this.entries[existing.taskId]?.lastEvent ? { event: structuredClone(this.entries[existing.taskId].lastEvent) } : {}) };
        }
        this.dispatches[correlation] = { signature };
        this.save();
        return { duplicate: false };
    }
    rejection(taskId, contextId, correlationId, event) {
        const dispatch = this.dispatches[correlationId];
        if (!dispatch)
            fail();
        if (dispatch.taskId) {
            const entry = this.get(dispatch.taskId);
            if (entry.lastEvent && entry.terminal)
                return structuredClone(entry.lastEvent);
            return this.event(entry.taskId, event(entry.taskId, entry.contextId), false, true);
        }
        const rejectedTask = this.entries[taskId] ? randomUUID() : taskId;
        this.start(rejectedTask, contextId, correlationId);
        return this.event(rejectedTask, event(rejectedTask, contextId), false, true);
    }
    start(taskId, contextId, correlationId) {
        if (this.entries[taskId] || !this.dispatches[correlationId] || this.dispatches[correlationId].taskId)
            fail();
        this.dispatches[correlationId].taskId = taskId;
        this.entries[taskId] = { taskId, contextId, correlationId, sequence: 0, terminal: false, interactions: [], responses: {} };
        this.save();
    }
    waiting(taskId, interaction) {
        validateInteraction(interaction);
        const entry = this.get(taskId);
        if (entry.terminal || entry.interaction && !entry.response || interaction.responseId !== null || entry.interactions.some(previous => previous.id === interaction.id))
            fail();
        const snapshot = structuredClone(interaction);
        entry.interactions.push(snapshot);
        entry.interaction = snapshot;
        delete entry.response;
        this.save();
    }
    accept(taskId, response) {
        validateResponse(response);
        const entry = this.get(taskId);
        const old = entry.responses[response.responseId];
        if (old) {
            if (!same(old, response))
                fail();
            return false;
        }
        if (entry.response || entry.terminal || !entry.interaction)
            fail();
        answer(entry.interaction, response);
        const snapshot = entry.interactions.at(-1);
        if (!snapshot || snapshot.id !== entry.interaction.id || snapshot.responseId !== null)
            fail();
        entry.response = structuredClone(response);
        entry.responses[response.responseId] = entry.response;
        entry.interaction.responseId = response.responseId;
        snapshot.responseId = response.responseId;
        this.save();
        return true;
    }
    get(taskId) { return this.entries[taskId] ?? fail(); }
    event(taskId, a2a, waiting, terminal) {
        const entry = this.get(taskId);
        entry.terminal = terminal;
        const metadata = { version: 1, eventId: randomUUID(), eventSequence: ++entry.sequence, ...(entry.interaction ? { interactionId: entry.interaction.id } : {}), ...(entry.response ? { responseId: entry.response.responseId } : {}), ...(waiting ? { interaction: entry.interaction } : {}) };
        a2a.metadata = { sunsetDelegation: metadata };
        entry.lastEvent = structuredClone(a2a);
        this.save();
        return a2a;
    }
    save() { mkdirSync(dirname(this.path), { recursive: true }); const temp = this.path + "." + randomUUID() + ".tmp"; const fd = openSync(temp, "wx", 0o600); try {
        writeFileSync(fd, JSON.stringify({ version: 3, entries: this.entries, dispatches: this.dispatches }));
        fsyncSync(fd);
    }
    finally {
        closeSync(fd);
    } renameSync(temp, this.path); }
}
function dictionary(value) { fields(value, Object.keys(value ?? {})); }
function same(left, right) { return JSON.stringify(left) === JSON.stringify(right); }
function validateResponse(response) {
    fields(response, ["responseId", "interactionId", "input"]);
    guid(response.responseId);
    guid(response.interactionId);
    fields(response.input, ["answers"]);
    dictionary(response.input.answers);
    bounded(response.input);
}
function validateInteraction(value) {
    fields(value, ["id", "kind", "version", "payload", "responseId"]);
    guid(value.id);
    if (value.kind !== "agent.questions" || value.version !== 1)
        fail();
    if (value.responseId !== null)
        guid(value.responseId);
    fields(value.payload, ["questions"]);
    if (!Array.isArray(value.payload.questions) || value.payload.questions.length === 0)
        fail();
    bounded(value.payload);
    const questionIds = new Set();
    for (const q of value.payload.questions) {
        fields(q, ["questionId", "question", "options", "multiSelect", "freeTextAllowed"], ["header", "detail"]);
        const questionId = id(q.questionId);
        if (questionIds.has(questionId))
            fail();
        questionIds.add(questionId);
        text(q.question);
        if (q.header !== undefined)
            text(q.header, 1000);
        if (q.detail !== undefined)
            text(q.detail);
        // The fixed SDK listener always permits custom text, including option questions.
        if (typeof q.multiSelect !== "boolean" || q.freeTextAllowed !== true || !Array.isArray(q.options))
            fail();
        const labels = new Set();
        for (const [index, option] of q.options.entries()) {
            fields(option, ["id", "label"], ["description"]);
            if (option.id !== `option-${index}`)
                fail();
            const label = text(option.label);
            if (labels.has(label))
                fail();
            labels.add(label);
            if (option.description !== undefined)
                text(option.description);
        }
    }
}
function validateEntry(key, entry) {
    fields(entry, ["taskId", "contextId", "correlationId", "sequence", "terminal", "interactions", "responses"], ["interaction", "response", "lastEvent"]);
    if (id(entry.taskId) !== key || !Number.isSafeInteger(entry.sequence) || entry.sequence < 0 || typeof entry.terminal !== "boolean" || !Array.isArray(entry.interactions))
        fail();
    id(entry.contextId);
    id(entry.correlationId);
    dictionary(entry.responses);
    const rounds = new Map(), accepted = new Set();
    for (const [index, interaction] of entry.interactions.entries()) {
        validateInteraction(interaction);
        if (rounds.has(interaction.id))
            fail();
        rounds.set(interaction.id, interaction);
        if (interaction.responseId === null) {
            if (index !== entry.interactions.length - 1)
                fail();
        }
        else {
            const response = entry.responses[interaction.responseId];
            if (!response || accepted.has(interaction.responseId))
                fail();
            validateResponse(response);
            if (response.responseId !== interaction.responseId)
                fail();
            // Validate every answer against its own immutable question payload, not the current round.
            answer(interaction, response);
            accepted.add(interaction.responseId);
        }
    }
    if (Object.keys(entry.responses).length !== accepted.size || Object.keys(entry.responses).some(key => !accepted.has(key)))
        fail();
    const current = entry.interactions.at(-1);
    if (current) {
        if (!entry.interaction || !same(entry.interaction, current))
            fail();
        if (current.responseId === null) {
            if (Object.hasOwn(entry, "response"))
                fail();
        }
        else if (!entry.response || !same(entry.response, entry.responses[current.responseId]))
            fail();
    }
    else if (Object.hasOwn(entry, "interaction") || Object.hasOwn(entry, "response"))
        fail();
    if (Object.hasOwn(entry, "lastEvent")) {
        const last = entry.lastEvent;
        fields(last, ["taskId", "contextId", "status", "metadata"]);
        if (last.taskId !== key || last.contextId !== entry.contextId)
            fail();
        const status = last.status;
        fields(status, ["state"], ["message", "timestamp"]);
        if (!["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING", "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"].includes(String(status.state)))
            fail();
        if (entry.terminal !== ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"].includes(String(status.state)))
            fail();
        const metadata = last.metadata;
        fields(metadata, ["sunsetDelegation"]);
        const event = metadata.sunsetDelegation;
        fields(event, ["version", "eventId", "eventSequence"], ["interactionId", "responseId", "interaction"]);
        if (event.version !== 1 || event.eventSequence !== entry.sequence || entry.sequence < 1)
            fail();
        guid(event.eventId);
        const eventRound = event.interactionId === undefined ? undefined : rounds.get(guid(event.interactionId));
        if (event.interactionId !== undefined && !eventRound)
            fail();
        if (event.responseId !== undefined && (!eventRound || guid(event.responseId) !== eventRound.responseId))
            fail();
        // waiting() and accept() commit before publishing their next event. The last
        // event may still describe the immediately preceding round or pre-answer state.
        if (eventRound !== current && current) {
            if (entry.terminal || current.responseId !== null || eventRound !== entry.interactions.at(-2))
                fail();
        }
        if (status.state === "TASK_STATE_INPUT_REQUIRED") {
            if (!eventRound || !event.interaction)
                fail();
            validateInteraction(event.interaction);
            if (!same(event.interaction, { ...eventRound, responseId: event.responseId ?? null }))
                fail();
        }
        else if (event.interaction !== undefined)
            fail();
        if (status.state === "TASK_STATE_SUBMITTED" && eventRound)
            fail();
        if (eventRound && ["TASK_STATE_WORKING", "TASK_STATE_COMPLETED"].includes(String(status.state)) && event.responseId === undefined)
            fail();
    }
    else if (entry.sequence !== 0 || entry.terminal)
        fail();
}
/** JSON.parse alone loses duplicate keys. Scan the grammar first without normalizing source values. */
function strictJson(source) {
    let i = 0;
    function space() { while (/\s/.test(source[i] ?? 'x'))
        i++; }
    function string() { const start = i++; while (i < source.length) {
        if (source[i++] === '"')
            return JSON.parse(source.slice(start, i));
        if (source[i - 1] === '\\')
            i++;
    } return fail(); }
    function value(depth) {
        if (depth > 64)
            fail();
        space();
        const c = source[i];
        if (c === '{') {
            i++;
            space();
            const keys = new Set();
            if (source[i] === '}') {
                i++;
                return;
            }
            while (true) {
                space();
                if (source[i] !== '"')
                    fail();
                const key = string();
                if (keys.has(key))
                    fail();
                keys.add(key);
                space();
                if (source[i++] !== ':')
                    fail();
                value(depth + 1);
                space();
                if (source[i++] === '}')
                    return;
                if (source[i - 1] !== ',')
                    fail();
            }
        }
        else if (c === '[') {
            i++;
            space();
            if (source[i] === ']') {
                i++;
                return;
            }
            while (true) {
                value(depth + 1);
                space();
                if (source[i++] === ']')
                    return;
                if (source[i - 1] !== ',')
                    fail();
            }
        }
        else if (c === '"')
            string();
        else {
            const start = i;
            while (i < source.length && !/[\s,}\]]/.test(source[i]))
                i++;
            if (i === start)
                fail();
            JSON.parse(source.slice(start, i));
        }
    }
    value(0);
    space();
    if (i !== source.length)
        fail();
    return JSON.parse(source);
}
