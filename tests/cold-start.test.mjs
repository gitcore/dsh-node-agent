import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { Context, Service } from '@deepseek-ai/cordis';
import * as nodeAgent from '../lib/index.js';
import { HubConnectionManager } from '../lib/connection/hub-connection.js';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const turn = () => new Promise(r => setImmediate(r));
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');

async function fixture() {
  // A fresh file under this isolated stage; no live configuration or SDK state is read.
  const directory = resolve('.tmp/cold-start-tests'); mkdirSync(directory, { recursive: true });
  const root = realpathSync(mkdtempSync(join(directory, 'fixture-')));
  const workspace = join(root, 'workspace'); mkdirSync(workspace);
  const sidecar = join(root, 'contexts.json'); const profile = join(root, 'profile');
  const environment = {
    SUNSET_HUB_URL: 'http://127.0.0.1:1/cluster-link/hub', SUNSET_NODE_ID: '101',
    SUNSET_NODE_TOKEN: 'fixture-only-node-key-not-live', SUNSET_DSH_VERSION: '0.1.7-rc.1',
    SUNSET_WORKSPACE: workspace, SUNSET_WORKSPACE_ROOTS: workspace,
    SUNSET_PROFILE_SCOPE: profile, SUNSET_CONTEXT_BINDINGS_FILE: sidecar,
  };
  const previous = new Map(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  writeFileSync(sidecar, JSON.stringify({ version: 1,
    scope: { hubUrl: environment.SUNSET_HUB_URL, nodeId: '101', profile },
    contexts: [{ contextId: 'context-fixture', nativeSessionId: 'native-fixture', pendingSessionId: null,
      cwd: workspace, workspaceHint: 'workspace-fixture', workspace, preset: 'fixture-preset',
      selection: { provider: 'fixture-provider', model: 'fixture-model' } }] }));
  const originalHash = hash(sidecar);
  const ctx = new Context(); const calls = []; const ready = deferred();
  let started = 0, modelCalls = 0, workspaceActive = false;
  const originalStart = HubConnectionManager.prototype.start;
  HubConnectionManager.prototype.start = async function() {
    started++;
    assert.equal(workspaceActive, true, 'actual node apply must not start hub before Service.init finishes');
    this.connection = { state: 'Connected', async stop() {}, async invoke(method, value) {
      calls.push({ method, value: structuredClone(value) });
      if (method === 'reportCapabilities') return { acceptedRevision: value.revision };
      if (method === 'readyNode') { ready.resolve(); return {}; }
      return { nodeId: '101', endpointType: 'dsh', nodeType: 'dsh', connectionId: 'fixture-connection', link: {} };
    } };
    this.setState('connected'); await this.register();
  };
  async function service(name, implementation) {
    class FixtureService extends Service { constructor(ctx) { super(ctx, name); Object.assign(this, implementation); } }
    await ctx.plugin(FixtureService);
  }
  class FixtureWebEntry {
    static inject = ['webServer'];
    constructor(ctx) {
      ctx.on('webserver/entry-url', (baseUrl, entries) => {
        entries.push({ label: 'dsh web', url: `${baseUrl}/?token=fixture-only-public-web-token-123456`, open: true });
      });
    }
  }
  await service('agents', { create() { modelCalls++; throw Error('model-call-forbidden'); }, resume() { modelCalls++; throw Error('model-call-forbidden'); } });
  await service('sessions', { list: () => [] }); await service('sessionPersistence', {});
  await service('webServer', {}); await ctx.plugin(FixtureWebEntry);
  await service('agentPresets', { async list() { return [{ id: 'fixture-preset', name: 'Fixture' }]; }, async resolve() { return { id: 'fixture-preset' }; } });
  await service('agentDefaultModel', { currentSelection: () => ({ provider: 'fixture-provider', model: 'fixture-model' }) });
  await service('llm', { listProviders: () => [{ id: 'fixture-provider', name: 'Fixture' }],
    async listModels() { return [{ provider: 'fixture-provider', id: 'fixture-model', name: 'Fixture' }]; },
    async resolveModelInfo() { return { provider: 'fixture-provider', id: 'fixture-model', name: 'Fixture' }; } });
  const entered = deferred(), release = deferred();
  class DelayedWorkspace extends Service {
    constructor(ctx) { super(ctx, 'workspaceRegistry'); }
    async [Service.init]() { entered.resolve(); await release.promise; workspaceActive = true; }
    list() {
      assert.equal(workspaceActive, true);
      return [{ id: 'workspace-fixture', title: 'Fixture workspace', path: workspace, async attachSession() { assert.fail('No task should attach a session.'); } }];
    }
  }
  return { ctx, calls, ready, entered, release, DelayedWorkspace, sidecar, originalHash,
    get started() { return started; }, get modelCalls() { return modelCalls; },
    async dispose() {
      release.resolve(); await ctx.fiber.dispose(); await turn();
      assert.equal(hash(sidecar), originalHash, 'startup and teardown must retain exact durable identity bytes');
      HubConnectionManager.prototype.start = originalStart;
      for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      rmSync(root, { recursive: true, force: true });
    } };
}

test('real Cordis delayed Service.init gates actual node hub start and first matching ready catalog', async (t) => {
  const f = await fixture();
  try {
    const workspace = f.ctx.plugin(f.DelayedWorkspace); await f.entered.promise;
    const plugin = f.ctx.plugin(nodeAgent); await turn(); await turn();
    assert.equal(f.started, 0); assert.deepEqual(f.calls, []);
    assert.equal(f.ctx.get('clusterService'), undefined);
    f.release.resolve(); await workspace; await plugin; await f.ready.promise; await turn();
    assert.equal(f.started, 1);
    const registration = f.calls.find(x => x.method === 'registerNode').value;
    assert.equal(registration.protocolVersion, 4);
    assert.equal(registration.endpointType, 'dsh');
    assert.equal(registration.nodeId, '101');
    assert.equal(registration.nodeType, 'dsh');
    const report = f.calls.find(x => x.method === 'reportCapabilities').value;
    assert.equal(report.revision, 1); assert.equal(report.capabilities[0].state, 'ready');
    assert.equal(report.capabilities[0].catalog.defaultSelection.workspace, 'workspace-fixture');
    assert.equal(f.calls.find(x => x.method === 'readyNode').value.capabilityRevision, 1);
    assert.deepEqual(f.calls.map(x => x.method), ['registerNode', 'reportCapabilities', 'readyNode', 'reportWebAuthorization']);
    assert.equal(f.modelCalls, 0); assert.equal(hash(f.sidecar), f.originalHash);
    t.diagnostic(JSON.stringify({ hubStarts: f.started, firstRevision: report.revision, firstState: report.capabilities[0].state,
      matchingReady: 1, modelCalls: f.modelCalls, identityBeforeSha256: f.originalHash, identityAfterSha256: hash(f.sidecar) }));
  } finally { await f.dispose(); }
});

test('missing required workspace service never applies node, reports ready, or starts execution', async (t) => {
  const f = await fixture();
  try {
    f.ctx.plugin(nodeAgent); await turn(); await turn();
    assert.equal(f.started, 0); assert.deepEqual(f.calls, []); assert.equal(f.modelCalls, 0);
    assert.equal(f.ctx.get('clusterService'), undefined); assert.equal(hash(f.sidecar), f.originalHash);
    t.diagnostic(JSON.stringify({ hubStarts: f.started, hubCalls: f.calls.length, modelCalls: f.modelCalls,
      identityBeforeSha256: f.originalHash, identityAfterSha256: hash(f.sidecar) }));
  } finally { await f.dispose(); }
});
