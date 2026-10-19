/** Private native-session bindings. A2A identities stay on the host; session history stays in DSH. */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ModelSelection } from "@deepseek-ai/dsh-agent";
import { readExecution, type DshExecutionOptions } from "../protocol.js";

export interface RuntimeContextScope { hubUrl: string; nodeId: string; profile: string }
export interface RuntimeContextBinding {
  contextId: string;
  nativeSessionId: string | null;
  pendingSessionId: string | null;
  cwd: string;
  workspaceHint?: string;
  workspace?: string;
  execution?: DshExecutionOptions;
  preset: string;
  selection: ModelSelection;
}
interface State { version: 1; scope: RuntimeContextScope; contexts: RuntimeContextBinding[] }
function text(v: unknown): v is string { return typeof v === "string" && v.trim().length > 0; }
function exact(value: object, fields: string[]): boolean { return Object.keys(value).every(k => fields.includes(k)); }
function token(value: unknown): value is string { return text(value) && value.length <= 200 && !/[\s\x00-\x1f\x7f]/.test(value); }
function validBinding(v: RuntimeContextBinding): boolean {
  if (!exact(v, ["contextId", "nativeSessionId", "pendingSessionId", "cwd", "workspaceHint", "workspace", "execution", "preset", "selection"])) return false;
  if (!text(v.contextId) || !(v.nativeSessionId === null || token(v.nativeSessionId))
    || !(v.pendingSessionId === null || token(v.pendingSessionId)) || !(v.nativeSessionId || v.pendingSessionId)
    || (v.pendingSessionId !== null && v.pendingSessionId === v.nativeSessionId)
    || !text(v.cwd) || !isAbsolute(v.cwd) || !token(v.preset) || !v.selection || typeof v.selection !== "object"
    || !exact(v.selection, ["provider", "model", "reasoningEffort"]) || !token(v.selection.provider) || !token(v.selection.model)
    || !(v.selection.reasoningEffort === undefined || token(v.selection.reasoningEffort))
    || !(v.workspaceHint === undefined || text(v.workspaceHint))
    || !(v.workspace === undefined || v.workspace === v.cwd)) return false;
  if (v.execution !== undefined) { try { readExecution(v.execution); } catch { return false; } }
  return true;
}
function validState(state: State): boolean {
  if (!state || !exact(state, ["version", "scope", "contexts"]) || state.version !== 1 || !Array.isArray(state.contexts)
    || !state.scope || !exact(state.scope, ["hubUrl", "nodeId", "profile"])
    || state.contexts.some(v => !v || !validBinding(v)) || new Set(state.contexts.map(v => v.contextId)).size !== state.contexts.length) return false;
  const ids = state.contexts.flatMap(v => [v.nativeSessionId, v.pendingSessionId].filter((id): id is string => id !== null));
  return new Set(ids).size === ids.length;
}
function atomicWrite(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600); writeFileSync(fd, data); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, path);
    const dir = openSync(dirname(path), "r"); try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally { if (fd !== undefined) closeSync(fd); if (existsSync(temp)) unlinkSync(temp); }
}
export class RuntimeContextStore {
  private state: State;
  private writeFailure: unknown;
  constructor(private readonly path: string, scope: RuntimeContextScope, private readonly write = atomicWrite) {
    if (!isAbsolute(path) || !text(scope.hubUrl) || !text(scope.nodeId) || !text(scope.profile)) throw new Error("context-binding-configuration-invalid");
    // Only an absent sidecar is a fresh store. Corruption, permission and I/O errors propagate.
    let source: string;
    try { source = readFileSync(path, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; this.state = { version: 1, scope, contexts: [] }; return; }
    const state = JSON.parse(source) as State;
    if (!validState(state) || !isDeepStrictEqual(state.scope, scope))
      throw new Error("context-binding-store-invalid-or-wrong-scope");
    this.state = state;
  }
  get(contextId: string): RuntimeContextBinding | undefined {
    if (this.writeFailure) throw new Error("context-binding-store-write-failed", { cause: this.writeFailure });
    const record = this.state.contexts.find(v => v.contextId === contextId); return record && structuredClone(record);
  }
  save(record: RuntimeContextBinding): void {
    if (this.writeFailure) throw new Error("context-binding-store-write-failed", { cause: this.writeFailure });
    if (!validBinding(record)) throw new Error("context-binding-invalid");
    const state = structuredClone(this.state);
    const index = state.contexts.findIndex(v => v.contextId === record.contextId);
    if (index < 0) state.contexts.push(structuredClone(record)); else state.contexts[index] = structuredClone(record);
    if (!validState(state)) throw new Error("context-binding-native-id-reused");
    // A rename/dir-fsync failure can have an uncertain commit. Refuse further work until a fresh store reloads the disk reservation.
    try { this.write(this.path, JSON.stringify(state)); } catch (error) { this.writeFailure = error; throw error; }
    this.state = state;
  }
}
