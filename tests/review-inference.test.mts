import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { parseReviewRoute, selectReviewers, withReviewHost } from '../tools/naru-lib/review-inference.mjs';

const route = (model: string, unattended = false) => parseReviewRoute({ model, unattended, repositories: ['Org/App'],
    subscriptionOnly: true, expiresAt: new Date(Date.now() + 60000).toISOString() });
const gpt = route('openai/gpt-6.3-astra#high'), grok = route('xai/grok-4.7#medium');
const go = route('opencode-go/grok-4.7#high', true), deep = route('opencode-go/deepseek-v4.1-flash#high', true);

test('only opted-in Go routes can poll, and direct and Go Grok count once', () => {
    const routes = [gpt, grok, go, deep], models = new Set(routes.map(r => r.model));
    assert.deepEqual(selectReviewers(routes, models, 'manual', 'org/app').selected, [gpt, grok, deep]);
    assert.deepEqual(selectReviewers(routes, models, 'poll', 'org/app').selected, [go, deep]);
    const durable = parseReviewRoute({ model: gpt.model, subscriptionOnly: true, repositories: ['org/app'] });
    const long = parseReviewRoute({ ...deep, expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() });
    assert.deepEqual(selectReviewers([durable, long], models, 'manual', 'org/app').selected, [durable, long]);
    assert.throws(() => parseReviewRoute({ ...gpt, expiresAt: null }));
    assert.throws(() => selectReviewers(routes, models, 'manual', 'org/other'));
    assert.throws(() => selectReviewers([go, { ...deep, unattended: false }], models, 'poll', 'org/app'));
    for (const change of [{ unattended: true }, { subscriptionOnly: false }, { profile: 'unused' }, { repositories: [] },
        { model: 'claude-agent/fable#high' }, { model: 'openai/gpt-6.3-astra' }]) assert.throws(() => parseReviewRoute({ ...gpt, ...change }));
    models.delete(gpt.model);
    assert.deepEqual(selectReviewers(routes, models, 'benchmark').selected, [grok, deep]);
});

test('OpenCode owns inference: verify effort before evidence and after completion, deny tools and delete each session', async t => {
    const spawn = childProcess.spawn;
    let workers: { id: string; mode: string; permissions: unknown; model: { id: string } }[] = [];
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    t.mock.method(childProcess, 'spawn', (exe: string, args: string[], options: SpawnOptions) => {
        assert.equal(exe, 'opencode');
        assert.equal(args[0], 'serve');
        const config = JSON.parse(readFileSync(`${options.env!.XDG_CONFIG_HOME}/opencode/opencode.json`, 'utf8'));
        workers = Object.keys(config.agents).filter(id => id !== 'naru').map(id => {
            const { mode, permissions, model } = config.agents[id];
            return { id, mode, permissions, model: { ...model, id: model.model } };
        });
        if (!workers.length) assert.deepEqual(config.agents.naru.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
        assert.match(config.agents.naru.system, /primary native OpenCode coordinator/);
        assert.match(config.agents.naru.system, /# Naru Review/);
        assert.equal(config.providers, undefined);
        for (const key of ['HOME', 'USER', 'CLAUDE_CONFIG_DIR']) assert.equal(options.env![key], process.env[key]);
        for (const key of ['GH_TOKEN', 'OPENAI_API_KEY', 'XAI_API_KEY']) assert.equal(options.env![key], undefined);
        return spawn(process.execPath, ['-e', `console.log(JSON.stringify({url:'http://127.0.0.1:1234'}));process.stdin.resume()`], options);
    });
    syncBuiltinESMExports();
    const model = { providerID: 'openai', id: 'gpt-6.3-astra', variant: 'high' };
    let fault = '', prompts = 0, deleted = 0;
    let directory: string | null = null;
    const agent = 'naru';
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        const { origin, pathname, searchParams } = new URL(url);
        assert.equal(origin, 'http://127.0.0.1:1234');
        const ok = () => new Response(null, { status: 204 });
        const json = (data: unknown) => Response.json({ location: {}, data });
        if (pathname === '/api/plugin/await-activation') directory = searchParams.get('location[directory]');
        if (pathname === '/api/integration' && (!directory || searchParams.get('location[directory]') !== directory)) return json([]);
        if (workers.length) {
            const idle = { type: 'idle', outcome: 'succeeded' };
            const user = { type: 'user', id: 'msg_1' };
            const answer = { type: 'assistant', agent, model, finish: 'stop', content: [{ type: 'text', text: 'answer' }] };
            if (pathname === '/api/agent') return json([{ id: agent, mode: 'primary', permissions: [
                { action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: 'review.txt', effect: 'allow' },
                ...workers.map(w => ({ action: 'subagent', resource: w.id, effect: 'allow' })),
            ] }, ...workers]);
            if (pathname === '/api/session/ses_1/message') return json([idle, answer, { type: 'assistant', agent, model, finish: 'tool-calls',
                content: workers.map((w, i) => ({ type: 'tool', name: 'subagent', state: { status: 'completed', input: { agent: w.id },
                    metadata: { sessionID: `ses_child${i}`, status: 'completed' } } })) }, user]);
            const child = /^\/api\/session\/(ses_child(\d))(\/message)?$/.exec(pathname);
            if (child) {
                const { id: agent, model } = workers[Number(child[2])]!;
                if (!child[3]) return json({ id: child[1], parentID: 'ses_1', agent, model, outcome: 'succeeded', time: { created: 1, idle: 2 } });
                const read = (status: string) => ({ type: 'assistant', agent, model, finish: 'tool-calls', content: [
                    { type: 'tool', name: 'read', state: { status, input: { path: 'review.txt' }, content: [{ type: 'text', text: '1: evidence' }] } },
                ] });
                return json([idle, { ...answer, agent, model }, ...fault === 'denied' ? [] : [read('completed')], read('error'), user]);
            }
        }
        switch (pathname) {
            case '/api/plugin/await-activation': return ok();
            case '/api/provider': return json(['openai', 'xai', 'claude-agent'].map(id => ({ id, name: id, activation: 'auto', package: id })));
            case '/api/model': return json([model, { providerID: 'xai', id: 'grok-4.7', variant: 'medium' }, { providerID: 'claude-agent', id: 'opus', variant: 'high' }].map(({ providerID, id, variant }) =>
                ({ id, providerID, modelID: id, name: id, variants: [{ id: variant }], enabled: true, status: 'active', cost: [],
                    capabilities: { tools: true, input: ['text'], output: ['text'] }, time: { released: 0 }, limit: { context: 100000 } })));
            case '/api/integration': return json(Object.entries({ openai: ['oauth'], xai: ['key'], 'claude-agent': ['external', fault === 'mixed' ? 'key' : 'external'] })
                .map(([id, methods]) => ({ id, connections: methods.map(method => ({ type: 'credential', method })) })));
            case '/api/session': {
                const request = JSON.parse(String(init.body));
                assert.deepEqual(request.model, model);
                assert.equal(request.agent, agent);
                return json({ ...request, id: 'ses_1', model: fault === 'before' ? { ...model, variant: 'low' } : model });
            }
            case '/api/session/ses_1/prompt':
                prompts++;
                assert.deepEqual(JSON.parse(String(init.body)), { text: 'evidence' });
                return json({ sessionID: 'ses_1', id: 'msg_1' });
            case '/api/experimental/session/ses_1/wait': return ok();
            case '/api/session/ses_1/message': return json([{ type: 'idle', outcome: 'succeeded' },
                { type: 'assistant', agent, model: fault === 'after' ? { ...model, id: 'other' } : model, finish: 'stop',
                    content: [{ type: fault === 'tool' ? 'tool' : 'reasoning' }, { type: 'text', text: 'answer' }] }, { type: 'user', id: 'msg_1' }]);
            case '/api/session/ses_1': assert.equal(init.method, 'DELETE'); deleted++; return ok();
            default: throw new Error('Unexpected request');
        }
    });
    await withReviewHost(async (models, infer) => {
        assert.deepEqual([...models], [gpt.model, 'claude-agent/opus#high']);
        await assert.rejects(infer({ ...gpt, expiresAt: '2020-01-01T00:00:00Z' }, 'evidence'), /Renew/);
        const result = await infer(gpt, 'evidence');
        assert.deepEqual(result, { text: 'answer', sessionId: 'ses_1', observedModel: gpt.model, elapsedMs: result.elapsedMs, children: [] });
        for (fault of ['before', 'after', 'tool']) await assert.rejects(infer(gpt, 'evidence'), /OpenCode/);
        assert.equal(prompts, 3);
        assert.equal(deleted, 4);
        const team = { reviewers: [route('claude-agent/opus#high'), gpt], files: undefined };
        fault = 'denied';
        await assert.rejects(infer(gpt, 'evidence', team), /did not read all frozen evidence/);
        fault = 'recovered';
        assert.equal((await infer(gpt, 'evidence', team)).children?.length, 2);
    });
    fault = 'mixed';
    await withReviewHost(async models => assert.deepEqual([...models], [gpt.model]));
    await assert.rejects(withReviewHost(async () => assert.fail('wrong package reached benchmark'),
        { executable: 'opencode', provider: 'openai', package: 'unexpected' }), /provider package/);
});
