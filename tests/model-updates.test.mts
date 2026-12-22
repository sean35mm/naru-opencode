import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getNativeInstallPaths, installNative, nativeModels } from '../tools/naru-lib/native-install.mjs';

const source = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);

const fakeHost = `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('2.5.1'); process.exit(0); }
if (process.argv.length === 2) { console.log('OpenCode opened'); process.exit(0); }
const config = process.env.OPENCODE_CONFIG_DIR || (process.env.XDG_CONFIG_HOME || process.env.HOME + '/.config') + '/opencode';
const agents = JSON.parse(fs.readFileSync(config + '/opencode.json')).agents;
process.chdir(process.env.HOME);
const sessions = new Map();
const server = require('node:http').createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    fs.appendFileSync('requests', path + '\\n');
    const failure = fs.existsSync('failure') ? fs.readFileSync('failure', 'utf8') : '';
    const id = /^\\/api\\/(?:experimental\\/)?session\\/(ses_\\d+)/.exec(path)?.[1], model = sessions.get(id);
    let body = '';
    for await (const chunk of req) body += chunk;
    let data;
    if (path === '/api/plugin/await-activation' || path.endsWith('/wait') || req.method === 'DELETE') return res.writeHead(204).end();
    if (path === '/api/provider') {
        if (failure === 'limited') return res.writeHead(429).end();
        data = ['openai', 'xai', 'opencode-go', 'claude-agent'].map(id => ({ id, name: id, activation: 'enabled', package: id }));
    } else if (path === '/api/model') data = JSON.parse(fs.readFileSync('models'));
    else if (path === '/api/integration') data = JSON.parse(fs.readFileSync('connections'));
    else if (path === '/api/agent') data = failure === 'stale' ? [] : Object.entries(agents).map(([id, { mode, model }]) => ({ id, mode, model: model && { ...model, id: model.model } }));
    else if (path === '/api/session') {
        const request = JSON.parse(body);
        data = { ...request, id: 'ses_' + (sessions.size + 1) };
        sessions.set(data.id, request.model);
    } else if (path.endsWith('/prompt')) {
        fs.appendFileSync('prompts', model.id + '\\n');
        if (failure === model.id) return res.writeHead(403).end();
        data = { id: 'msg_1', sessionID: id };
    } else if (path.endsWith('/message')) data = [{ type: 'idle', outcome: 'succeeded' },
        { type: 'assistant', agent: 'naru', model, finish: 'stop', content: [{ type: 'text', text: 'OK' }] }, { type: 'user', id: 'msg_1' }];
    else return res.writeHead(400).end();
    res.end(JSON.stringify({ location: {}, data }));
});
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port })));`;

const model = (reference: string, released: number, changes = {}) => {
    const [providerID, id] = reference.split('/') as [string, string];
    return { id, modelID: id, providerID, name: id, status: 'active', enabled: true, variants: ['low', 'medium', 'high'].map(id => ({ id })),
        capabilities: { tools: true, input: ['text'], output: ['text'] }, time: { released }, cost: [], limit: { context: 1000 }, ...changes };
};
const current = [
    model('openai/gpt-6.3-astra', 10), model('openai/gpt-6-luna-fast', 10, { modelID: 'gpt-6-luna' }), model('xai/grok-4.7', 10),
    model('xai/grok-4.20', 5), model('opencode-go/deepseek-v4.1-flash', 10), model('opencode-go/glm-5.3-flash', 10), model('claude-agent/opus', 10),
];
const successors = [
    model('openai/gpt-7-astra', 30), model('openai/gpt-6.10-astra', 20), model('openai/gpt-6.1-luna-fast', 20, { modelID: 'gpt-6.1-luna' }),
    model('xai/grok-5', 30, { variants: [{ id: 'low' }, { id: 'high' }] }), model('opencode-go/deepseek-v5-flash', 30),
];
const decoys = [
    model('openai/gpt-8-astra', 40, { status: 'beta' }), model('openai/gpt-9-astra', 40, { modelID: 'alias' }), model('openai/gpt-9-astra-healthcare', 40),
    model('opencode-go/glm-5.4', 40), ...Array.from({ length: 2000 }, (_, i) => model(`openai/other-${i}`, 1)),
];
// OpenCode Go's public model list: monthly usage per plan, then input, cached input and output prices.
const goModels = Object.entries({
    'deepseek-v4.1-flash': [100, 200, 105, 0.15, 0.003, 0.6], 'deepseek-v5-flash': [100, 200, 105, 0.15, 0.003, 0.6],
    'qwen3.8-max': [15, 60, 20, 2, 0.25, 6], 'qwen4-max': [15, 60, 20, 1.5, 0.075, 4.5],
    'minimax-m3': [60, 180, 65, 0.3, 0.06, 1.2], 'minimax-m4': [15, 60, 20, 0.8, 0.05, 3.1], 'kimi-k3.1-pro': [60, 120, 65, 2, 0.2, 10],
}).map(([id, [go, plus, teams, input, read, output]]) => ({ id, go: { monthly_usage: { go, 'go-plus': plus, 'go-teams': teams } },
    cost: { text: { input: { price: input, cache: { read } }, output: { price: output } } } }));
const fakeGoList = `const real = fetch; globalThis.fetch = (url, init) => String(url).startsWith('https://opencode.ai/')
    ? Promise.resolve(Response.json({ data: ${JSON.stringify(goModels)} })) : real(url, init);`;
const fillers = Array.from({ length: 13 }, (_, i) => `fixture/model-${i}`);
const pool = ['openai/gpt-6.3-astra#medium', 'openai/gpt-6.3-astra#high', 'openai/gpt-6-luna-fast#medium', 'xai/grok-4.7#medium', 'xai/grok-4.7#high',
    'opencode-go/deepseek-v4.1-flash#high', 'opencode-go/glm-5.3-flash#high', 'claude-agent/opus#high', 'claude-agent/opus#medium', ...fillers];
const upgraded = ['openai/gpt-7-astra#medium', 'openai/gpt-7-astra#high', 'openai/gpt-6.1-luna-fast#medium', 'xai/grok-4.7#medium', 'xai/grok-5#high',
    'opencode-go/deepseek-v5-flash#high', ...pool.slice(6)];

test('automatic updates switch workers and reviews together and never block startup', async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'naru-models-')));
    t.after(() => rm(home, { recursive: true, force: true }));
    const root = join(home, '.config/opencode'), host = join(home, 'bin/opencode'), reviews = join(home, '.naru/reviews.json');
    const project = join(home, 'project');
    for (const path of ['bin', '.naru', 'project']) await mkdir(join(home, path));
    await writeFile(host, fakeHost, { mode: 0o700 });
    const env = { HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(fakeGoList)}` };
    const cli = async (...args: string[]) => (await run(process.execPath, [join(source, 'tools/naru-native.mjs'), 'models', '--opencode', host, ...args], { cwd: project, env })).stdout;
    const lines = async (file: string) => (await readFile(join(home, file), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    const fail = (mode: string) => mode ? writeFile(join(home, 'failure'), mode) : rm(join(home, 'failure'));
    const catalogue = (models: object[]) => writeFile(join(home, 'models'), JSON.stringify(models));
    const oauth = [{ type: 'credential', method: 'oauth' }], key = [{ type: 'credential', method: 'key' }];
    const connect = (xai: object[]) => writeFile(join(home, 'connections'), JSON.stringify([{ id: 'openai', connections: oauth },
        { id: 'xai', connections: xai }, { id: 'opencode-go', connections: key }]));
    const settings = { account: 'octocat', repositories: ['octocat/app'], routes: [
        { model: 'claude-agent/opus#high', repositories: ['octocat/app'], subscriptionOnly: true },
        { model: 'openai/gpt-6.3-astra#high', repositories: ['octocat/app'], subscriptionOnly: true, expiresAt: '2099-01-01T00:00:00Z' },
        { model: 'opencode-go/deepseek-v4.1-flash#low', repositories: ['octocat/app'], subscriptionOnly: true, unattended: true },
    ] };
    const routes = async () => JSON.parse(await readFile(reviews, 'utf8')).routes.map((route: { model: string }) => route.model);
    await writeFile(reviews, JSON.stringify(settings), { mode: 0o600 });
    await catalogue([...current, ...successors, ...decoys]);
    await connect(oauth);
    await installNative(root, source, true, pool, {}, host);

    // Off by default: no host, no output, no change.
    assert.equal(await cli('--auto'), '');
    assert.deepEqual(await lines('requests'), []);
    await assert.rejects(cli('--track', pool[0]!), /Unknown provider/);

    await cli('--track', 'openai,xai,opencode-go');
    const preview = await cli('--preview');
    assert.match(preview, /gpt-6\.3-astra#high -> openai\/gpt-7-astra#high \(after an access check\)/);
    assert.match(preview, /Skipped xai\/grok-5: it has no medium effort/);
    assert.doesNotMatch(preview, /4\.20|glm|opus|gpt-[89]/);
    assert.deepEqual(await nativeModels(root), pool);
    assert.deepEqual(await lines('prompts'), []);

    // A model the account cannot use stays out, and startup does not ask again that day.
    await fail('gpt-7-astra');
    assert.match(await cli('--auto'), /Kept openai\/gpt-6\.3-astra#high: openai\/gpt-7-astra failed its access check/);
    assert.deepEqual(await nativeModels(root), [...pool.slice(0, 2), ...upgraded.slice(2)]);
    assert.deepEqual(await routes(), ['claude-agent/opus#high', 'openai/gpt-6.3-astra#high', 'opencode-go/deepseek-v5-flash#low']);
    assert.deepEqual((await lines('prompts')).sort(), ['deepseek-v5-flash', 'gpt-6.1-luna-fast', 'gpt-7-astra', 'grok-5']);
    await fail('');
    assert.match(await cli('--auto'), /failed an access check in the last day/);
    assert.equal((await lines('prompts')).length, 4);

    await fail('stale');
    await assert.rejects(cli('--refresh'), /Restored your previous models/);
    assert.deepEqual(await nativeModels(root), [...pool.slice(0, 2), ...upgraded.slice(2)]);
    assert.equal((await routes())[1], 'openai/gpt-6.3-astra#high');
    await fail('');

    const before = (await lines('requests')).length, start = performance.now();
    const results = await Promise.allSettled([cli('--refresh'), cli('--refresh')]);
    t.diagnostic(`Two concurrent refreshes, 2016 models, 22 workers: ${(await lines('requests')).length - before} host requests, ${Math.round(performance.now() - start)}ms`);
    assert.ok(results.some(result => result.status === 'fulfilled'));
    for (const result of results) if (result.status === 'rejected') assert.match(result.reason.message, /changed|active|transaction|lock/);
    assert.deepEqual(await nativeModels(root), upgraded);
    assert.deepEqual(JSON.parse(await readFile(reviews, 'utf8')), { ...settings, routes: settings.routes.map((route, i) =>
        ({ ...route, model: ['claude-agent/opus#high', 'openai/gpt-7-astra#high', 'opencode-go/deepseek-v5-flash#low'][i] })) });
    assert.equal((await stat(reviews)).mode & 0o777, 0o600);
    const sent = (await lines('prompts')).length;
    assert.equal(await cli('--auto'), 'Skipped xai/grok-5: it has no medium effort.\n');
    assert.equal((await lines('prompts')).length, sent);

    // Undo restores both lists, and the restored versions stay until the provider is tracked again.
    await cli('--rollback');
    assert.deepEqual(await nativeModels(root), pool);
    assert.deepEqual(await routes(), settings.routes.map(route => route.model));
    await cli('--auto');
    assert.deepEqual(await nativeModels(root), pool);

    // An API key is billed per token, so it never qualifies.
    await connect(key);
    await cli('--track', 'xai');
    assert.match(await cli('--auto'), /grok-5 failed its access check \(Check the OpenCode subscription/);
    assert.equal((await lines('prompts')).length, sent);
    assert.deepEqual(await nativeModels(root), pool);

    // Someone who picked both versions keeps both, without a check on every start.
    const both = ['openai/gpt-6.3-astra#high', 'openai/gpt-7-astra#high'];
    await writeFile(reviews, JSON.stringify({ ...settings, routes: settings.routes.slice(0, 1) }));
    await cli('--set', both.join(','));
    await cli('--track', 'openai');
    await cli('--refresh');
    assert.deepEqual(await nativeModels(root), both);
    assert.equal((await lines('prompts')).length, sent);

    // With two older versions, one moves and undoing it restores and keeps both.
    const older = ['openai/gpt-6.3-astra#high', 'openai/gpt-6.10-astra#high'];
    await cli('--set', older.join(','));
    await cli('--refresh');
    assert.deepEqual(await nativeModels(root), [older[0], both[1]]);
    await cli('--rollback');
    await cli('--auto');
    assert.deepEqual(await nativeModels(root), older);
    await cli('--track', 'openai');

    // Startup keeps a Go model when the new version drains the shared allowance faster or cannot be compared.
    const go = ['kimi-k3.1-pro#high', 'qwen3.8-max#high', 'minimax-m3#high', 'minimax-m3#low'].map(id => `opencode-go/${id}`);
    const newer = ['kimi-k4-pro', 'qwen4-max', 'minimax-m4'].map(id => model(`opencode-go/${id}`, 30));
    await catalogue([...go.slice(0, 3).map(ref => model(ref.split('#')[0]!, 10)), model('opencode-go/kimi-k5-flash', 40), ...newer]);
    await cli('--set', go.join(','));
    const asked = (await lines('prompts')).length, kept = await cli('--auto');
    assert.match(kept, /Kept opencode-go\/minimax-m3: opencode-go\/minimax-m4 can use your OpenCode Go allowance up to about 11 times faster/);
    assert.match(kept, /Kept opencode-go\/kimi-k3\.1-pro: Naru could not check how fast opencode-go\/kimi-k4-pro/);
    assert.deepEqual(await nativeModels(root), [go[0], 'opencode-go/qwen4-max#high', go[2], go[3]]);
    assert.deepEqual((await lines('prompts')).slice(asked), ['qwen4-max']);
    await cli('--refresh');
    assert.deepEqual(await nativeModels(root), ['kimi-k4-pro#high', 'qwen4-max#high', 'minimax-m4#high', 'minimax-m4#low'].map(id => `opencode-go/${id}`));

    // A retired version still moves to its successor.
    await cli('--set', both[0]!);
    await catalogue([...current.slice(1), ...successors]);
    await fail('limited');
    const opened = await run('sh', [join(source, 'bin/naru'), 'start'], { cwd: project, env });
    assert.match(opened.stdout, /OpenCode opened/);
    assert.match(opened.stderr, /429[^]*keeping your current models/);
    assert.deepEqual(await nativeModels(root), [both[0]]);
    await fail('');
    assert.match((await run('sh', [join(source, 'bin/naru'), 'start'], { cwd: project, env })).stdout, /gpt-7-astra#high[^]*OpenCode opened/);
    assert.deepEqual(await nativeModels(root), [both[1]]);

    // Tracking saved by 2.0.0 no longer works, so it must not stop silently.
    const { profilePath } = getNativeInstallPaths(root);
    const { automaticUpdates: _, ...preferences } = JSON.parse(await readFile(profilePath, 'utf8')).preferences;
    await writeFile(profilePath, JSON.stringify({ ...JSON.parse(await readFile(profilePath, 'utf8')),
        preferences: { ...preferences, modelUpdates: [{ reference: both[1], track: true }] } }));
    assert.match(await cli('--auto'), /Tracking set up in Naru 2\.0\.0 no longer applies/);
});
