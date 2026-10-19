import type { Context } from "@deepseek-ai/cordis";
import type { AgentPresetRegistry } from "@deepseek-ai/dsh-agent-preset-registry";
import type { LlmRuntime } from "@deepseek-ai/dsh-llm";
import type { AgentDefaultModelConfig } from "@deepseek-ai/dsh-agent-default-model";
import type { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import type {} from "@deepseek-ai/dsh-settings";
import type { PluginConfig } from "./protocol.js";
import { allowedWorkspace, resolveWorkspace } from "./task/workspace.js";

export interface CapabilityDescriptor { id: string; version: 1; state: "ready" | "unconfigured" | "unavailable"; reasonCode?: string; catalog: DshCatalog | Record<string, never>; }
export interface CapabilityReport { schemaVersion: 1; revision: number; capabilities: CapabilityDescriptor[]; refreshRequestId?: string; }
export interface DshCatalog {
  source: "runtime";
  interaction?: { kind: "agent.questions"; version: 1; resumeAfterRestart: false };
  workspaces: { id: string; label: string }[];
  presets: { id: string; label: string; available: boolean; reasonCode?: string }[];
  providers: { id: string; label: string }[];
  models: { provider: string; id: string; label: string; reasoning?: { efforts: string[]; defaultEffort?: string } }[];
  defaultSelection?: { workspace?: string; agentPreset: string; provider: string; model: string; reasoningEffort?: string };
}
const emptyCatalog = (): DshCatalog => ({ source: "runtime", workspaces: [], presets: [], providers: [], models: [] });
const noLog = { info() {}, warn() {}, error() {}, debug() {} };
export async function buildDshCapabilities(ctx: Context, config: PluginConfig, readWebToken: () => string): Promise<CapabilityDescriptor[]> {
  let execution: CapabilityDescriptor;
  try {
    const workspaces = ctx.get("workspaceRegistry") as WorkspaceRegistry | undefined;
    const presets = ctx.get("agentPresets") as AgentPresetRegistry | undefined;
    const llm = ctx.get("llm") as LlmRuntime | undefined;
    const defaults = ctx.get("agentDefaultModel") as AgentDefaultModelConfig | undefined;
    if (!workspaces || !presets || !llm || !defaults) throw new Error("dsh-runtime-unavailable");
    const catalog = emptyCatalog();
    if (ctx.get("userQuestions")) catalog.interaction = { kind: "agent.questions", version: 1, resumeAfterRestart: false };
    for (const workspace of workspaces.list()) {
      if (await allowedWorkspace(workspace, config)) catalog.workspaces.push({ id: String(workspace.id), label: workspace.title });
    }
    for (const preset of await presets.list()) catalog.presets.push({ id: preset.id, label: preset.name ?? preset.id,
      available: !preset.broken, ...(preset.broken ? { reasonCode: "preset-unavailable" } : {}) });
    for (const provider of llm.listProviders()) {
      catalog.providers.push({ id: provider.id, label: provider.name });
      for (const model of await llm.listModels(provider.id)) {
        if (model.provider !== provider.id) throw new Error("catalog-provider-model-mismatch");
        const info = await llm.resolveModelInfo(provider.id, model.id);
        if (info.provider !== provider.id || info.id !== model.id) throw new Error("catalog-provider-model-mismatch");
        catalog.models.push({ provider: provider.id, id: model.id, label: model.name,
          ...(info.reasoning === undefined ? {} : { reasoning: { efforts: info.reasoning.efforts.map(e => String(e.id)),
            ...(info.reasoning.defaultEffort === undefined ? {} : { defaultEffort: String(info.reasoning.defaultEffort) }) } }) });
      }
    }
    if (!catalog.workspaces.length || !catalog.presets.some(p => p.available) || !catalog.providers.length || !catalog.models.length) {
      execution = { id: "dsh.a2a", version: 1, state: "unconfigured", reasonCode: "dsh-execution-catalog-missing", catalog };
    } else {
      const preset = await presets.resolve();
      const selection = defaults.currentSelection();
      const target = await resolveWorkspace(ctx, config, undefined, noLog);
      const workspace = workspaces.list().find(w => w.path === target.path);
      if (!workspace || preset.broken) throw new Error("dsh-default-selection-invalid");
      catalog.defaultSelection = { workspace: String(workspace.id), agentPreset: preset.id, provider: selection.provider, model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: String(selection.reasoningEffort) }) };
      execution = { id: "dsh.a2a", version: 1, state: "ready", catalog };
    }
    validateDshCatalog(catalog);
  } catch {
    // Raw SDK diagnostics may contain prompt, endpoint or configuration secrets.
    execution = { id: "dsh.a2a", version: 1, state: "unavailable", reasonCode: "dsh-catalog-unavailable", catalog: emptyCatalog() };
  }
  let authorized = false;
  try { authorized = Boolean(readWebToken()); } catch { }
  return [execution, { id: "dsh.web-authorization", version: 1, state: authorized ? "ready" : "unconfigured",
    ...(authorized ? {} : { reasonCode: "authorization-missing" }), catalog: {} }];
}
function id(value: string): void { if (typeof value !== "string" || value.length < 1 || value.length > 200 || /[\s\x00-\x1f\x7f-\x9f]/u.test(value)) throw new Error("invalid-catalog-id"); }
function label(value: string): void { if (typeof value !== "string" || value.length > 256 || /[\x00-\x1f\x7f-\x9f]/u.test(value)) throw new Error("invalid-catalog-label"); }
function unique(values: string[], maximum: number): void { if (values.length > maximum || new Set(values).size !== values.length) throw new Error("catalog-limit-or-duplicate"); values.forEach(id); }
export function validateDshCatalog(catalog: DshCatalog): void {
  unique(catalog.workspaces.map(x => x.id), 256); unique(catalog.presets.map(x => x.id), 64); unique(catalog.providers.map(x => x.id), 32);
  if (catalog.models.length > 256) throw new Error("catalog-model-limit");
  for (const list of [catalog.workspaces, catalog.presets, catalog.providers, catalog.models]) list.forEach(x => label(x.label));
  const pairs = new Set<string>();
  for (const model of catalog.models) {
    id(model.id); id(model.provider);
    if (!catalog.providers.some(p => p.id === model.provider)) throw new Error("catalog-provider-reference");
    const pair = JSON.stringify([model.provider, model.id]);
    if (pairs.has(pair)) throw new Error("catalog-model-duplicate"); pairs.add(pair);
    if (model.reasoning) { unique(model.reasoning.efforts, 8); if (model.reasoning.defaultEffort !== undefined && !model.reasoning.efforts.includes(model.reasoning.defaultEffort)) throw new Error("catalog-effort-default"); }
  }
  const defaults = catalog.defaultSelection;
  if (defaults) {
    if (!catalog.presets.some(p => p.id === defaults.agentPreset && p.available) || (defaults.workspace !== undefined && !catalog.workspaces.some(w => w.id === defaults.workspace))) throw new Error("catalog-default-reference");
    const model = catalog.models.find(m => m.provider === defaults.provider && m.id === defaults.model);
    if (!model || (defaults.reasoningEffort !== undefined && !model.reasoning?.efforts.includes(defaults.reasoningEffort))) throw new Error("catalog-default-model-effort");
  }
}

/** One reporter is owned by exactly one authenticated connection generation. */
export class CapabilityPublisher {
  private acceptedRevision = 0;
  private pending: CapabilityReport | undefined;
  private tail: Promise<void> = Promise.resolve();
  constructor(private readonly build: () => Promise<CapabilityDescriptor[]>, private readonly invoke: (method: string, argument: unknown) => Promise<unknown>, private readonly current: () => boolean) {}
  get revision(): number { return this.acceptedRevision; }
  private dirty = false;
  private dirtyOperation: Promise<void> | undefined;
  refresh(requestId?: string): Promise<void> {
    if (requestId !== undefined) return this.enqueue(requestId);
    this.dirty = true;
    if (this.dirtyOperation) return this.dirtyOperation;
    this.dirtyOperation = Promise.resolve().then(async () => {
      while (true) {
        if (!this.dirty) { this.dirtyOperation = undefined; return; }
        this.dirty = false; await this.enqueue();
      }
    }).catch(error => { this.dirtyOperation = undefined; throw error; });
    return this.dirtyOperation;
  }
  private enqueue(requestId?: string): Promise<void> {
    const operation = this.tail.catch(() => {}).then(async () => {
      if (!this.current()) throw new Error("capability-connection-expired");
      if (this.pending) await this.sendPending();
      if (this.acceptedRevision >= Number.MAX_SAFE_INTEGER) throw new Error("capability-revision-exhausted");
      const report: CapabilityReport = { schemaVersion: 1, revision: this.acceptedRevision + 1, capabilities: await this.build(), ...(requestId === undefined ? {} : { refreshRequestId: requestId }) };
      if (Buffer.byteLength(JSON.stringify(report), "utf8") > 128 * 1024) throw new Error("capability-report-too-large");
      if (!this.current()) throw new Error("capability-connection-expired");
      this.pending = structuredClone(report);
      await this.sendPending();
    });
    this.tail = operation;
    return operation;
  }
  private async sendPending(): Promise<void> {
    if (!this.current()) throw new Error("capability-connection-expired");
    const report = this.pending!;
    const ack = await this.invoke("reportCapabilities", structuredClone(report)) as { acceptedRevision?: unknown };
    if (!this.current()) throw new Error("capability-connection-expired");
    if (ack?.acceptedRevision !== report.revision) throw new Error("capability-ack-mismatch");
    this.acceptedRevision = report.revision; this.pending = undefined;
    await this.invoke("readyNode", { capabilityRevision: report.revision });
  }
}
