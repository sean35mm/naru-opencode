import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getNativeInstallPaths, installNative, nativeModels } from '../tools/naru-lib/native-install.mjs';

const source = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);
const efforts = (version: string) => ['medium', 'high'].map(effort => `openai/gpt-${version}-astra#${effort}`);
const pins = ['claude-agent/opus#high', 'openai/gpt-6-luna-fast#medium', ...Array.from({ length: 18 }, (_, i) => `fixture/model-${i}`)];

test('native model preflight qualifies exact routes, verifies fresh workers and recovers with a fake host', async t => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), 'naru-models-')));
    t.after(() => rm(tmp, { recursive: true, force: true }));
    const root = join(tmp, 'config'), host = join(tmp, 'opencode.cjs'), paths = getNativeInstallPaths(root);
    const file = join(root, 'naru-subscription-routes.json');
    const cli = async (...args: string[]) => (await run(process.execPath, [join(source, 'tools/naru-native.mjs'), 'models', '--opencode', host, '--dir', root, ...args], { cwd: tmp })).stdout;
    const state = () => Promise.all([paths.configPath, paths.ownershipPath, paths.profilePath].map(path => readFile(path)));
    const requests = async () => (await readFile(join(tmp, 'requests'), 'utf8')).trim().split('\n');
    await writeFile(host, `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('2.5.1'); process.exit(0); }
const fs = require('node:fs');
const agents = JSON.parse(fs.readFileSync((process.env.OPENCODE_CONFIG_DIR || process.env.XDG_CONFIG_HOME+'/opencode') + '/opencode.json')).agents;
process.chdir(__dirname);
let model, file;
const server = require('node:http').createServer(async (req,res) => {
    const path = req.url.split('?')[0];
    fs.appendFileSync('requests', path + '\\n');
    const mode = fs.existsSync('failure') && fs.readFileSync('failure','utf8');
    if (path === '/api/plugin/await-activation') return res.writeHead(204).end();
    if (path === '/api/provider' && mode === 'limited') return res.writeHead(429).end();
    let data;
    if (path === '/api/provider') data = ['openai','xai','opencode-go','claude-agent'].map(id => ({ id, name:id, activation:'enabled', package:'fixture-'+id }));
    else if (path === '/api/model') data = mode === 'partial' ? [] : JSON.parse(fs.readFileSync('models'));
    else if (path === '/api/agent') data = mode === 'stale' ? [] : Object.entries(agents).map(([id,{mode,model}]) => ({id,mode,model:model && {...model,id:model.model}}));
    else if (path === '/api/integration') data = [{id:'openai',connections:[{type:'credential',method:'oauth'}]}];
    else if (path === '/api/session' || path.endsWith('/prompt')) {
        let body = '';
        for await (const chunk of req) body += chunk;
        const request = JSON.parse(body);
        if (path === '/api/session') {
            model = request.model;
            data = {...request,id:'ses_1'};
        } else {
            if (mode === 'quota') return res.writeHead(429).end();
            if (mode === 'revoke') fs.unlinkSync('config/naru-subscription-routes.json');
            file = JSON.parse(request.text.split('\\nEvidence:\\n')[1]).files[0].path;
            fs.appendFileSync('prompts', JSON.stringify({model,text:request.text})+'\\n');
            data = {id:'msg_1',sessionID:'ses_1'};
        }
    } else if (path.endsWith('/wait') || req.method === 'DELETE') return res.writeHead(204).end();
    else if (path.endsWith('/message')) {
        const block = ['src/invoice.js','src/queue.js'].includes(file) || (model.variant === 'high' && model.id === 'gpt-6.10-astra' && file === 'src/archive.js');
        const text = JSON.stringify({complete:true,reviewedPaths:[file],summary:'Checked behavior',
            objectiveAssessment:{source:'pull-request',status:'met',confidence:'High',summary:'Checked',rationale:'Checked code'},
            findings:block ? [{path:file,priority:'P1',severity:'High',confidence:'High',body:'Proposed blocker'}] : []});
        data = [{type:'idle',outcome:'succeeded'},{type:'assistant',agent:'naru',model,finish:'stop',content:[{type:'text',text}]},{type:'user',id:'msg_1'}];
    }
    else return res.writeHead(400).end();
    res.end(JSON.stringify({location:{},data}));
});
server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({url:'http://127.0.0.1:'+server.address().port})));`, { mode: 0o700 });
    const model = (id: string) => ({ id, modelID: id, providerID: 'openai', name: id, status: 'active', enabled: true, variants: [{ id: 'medium' }, { id: 'high' }],
        capabilities: { tools: true, input: ['text'], output: ['text'] }, time: { released: 1 }, cost: [], limit: { context: 1000 } });
    await writeFile(join(tmp, 'models'), JSON.stringify([
        ...Array.from({ length: 2000 }, (_, i) => model(`other-${i}`)), model('gpt-6.2-astra'), model('gpt-6.10-astra'), model('gpt-6.9-astra'),
        { ...model('gpt-7.0-astra'), status: 'beta' }, { ...model('gpt-7.1-astra'), modelID: 'alias' },
        { ...model('gpt-7.2-astra'), capabilities: { ...model('x').capabilities, tools: false } }, model('gpt-8.0-astra'),
    ]));
    const pool = [...efforts('6.2'), ...pins];
    await installNative(root, source, true, pool, {}, host);
    assert.equal(await cli('--auto'), '');
    await assert.rejects(cli('--track', pins[0]!), /Tracking requires/);
    await cli('--track', efforts('6.2').join(','));
    const original = await state();
    await assert.rejects(cli('--auto'), /subscription-only qualification/);
    const qualification = { schemaVersion: 1, directory: tmp, providerPackage: 'fixture-openai', billing: 'subscription-only', meteredFallback: false,
        retries: 'subscription-only', auxiliary: 'subscription-only', dataPolicy: 'same-approved-policy', expiresAt: new Date(Date.now() + 600000).toISOString(),
        privateBenchmarkPassed: ['6.9', '6.10', '7.0', '7.1', '7.2'].flatMap(efforts),
        references: ['6.2', '6.9', '6.10', '7.0', '7.1', '7.2'].flatMap(efforts) };
    const qualify = (changes = {}) => writeFile(file, JSON.stringify({ ...qualification, ...changes }), { mode: 0o600 });
    for (const changes of [{ meteredFallback: true }, { auxiliary: 'unknown' }, { retries: 'metered' }, { dataPolicy: 'unknown' }, { directory: '/' }, { expiresAt: '2000-01-01T00:00:00Z' }]) {
        await qualify(changes);
        await assert.rejects(cli('--auto'), /subscription-only qualification/);
    }
    await chmod(file, 0o644);
    await assert.rejects(cli('--auto'), /owned regular file/);
    await chmod(file, 0o600);
    await assert.rejects(requests(), /ENOENT/);
    await qualify({ providerPackage: 'different' });
    await assert.rejects(cli('--auto'), /provider package/);
    await qualify({ references: efforts('6.2') });
    assert.match(await cli('--auto'), /No qualified upgrades/);
    await qualify({ privateBenchmarkPassed: undefined });
    assert.match(await cli('--auto'), /no private benchmark qualification/);
    assert.deepEqual(await state(), original);
    await qualify({ privateBenchmarkPassed: ['openai/gpt-6.*-astra#medium'] });
    await assert.rejects(cli('--preview'), /invalid private benchmark/);
    await qualify({ references: ['openai/gpt-6.*-astra#medium', efforts('6.2')[1]] });
    const scoped = await cli('--preview');
    assert.match(scoped, /-> openai\/gpt-6\.10-astra#medium/);
    assert.doesNotMatch(scoped, /-> openai\/gpt-(?:8\.|.*#high)/);
    await qualify();
    const failure = join(tmp, 'failure');
    await writeFile(failure, 'limited');
    const count = (await requests()).length;
    await assert.rejects(cli('--refresh'), /429/);
    assert.deepEqual((await requests()).slice(count), ['/api/plugin/await-activation', '/api/provider']);
    await writeFile(failure, 'partial');
    await assert.rejects(cli('--auto'), /cannot confirm/);
    await writeFile(failure, 'stale');
    await assert.rejects(cli('--auto'), /Restored previous workers/);
    await rm(failure);
    const preview = await cli('--preview');
    assert.match(preview, /6\.10-astra#medium/);
    assert.match(preview, /Skipped openai\/gpt-8\.0-astra#high/);
    assert.deepEqual(await state(), original);
    const before = (await requests()).length, start = performance.now();
    const results = await Promise.allSettled([cli('--auto'), cli('--auto')]);
    const calls = (await requests()).slice(before);
    t.diagnostic(`Two concurrent refreshes, 2007 models, 22 workers: ${calls.length} host requests, ${Math.round(performance.now() - start)}ms`);
    assert.ok(results.some(result => result.status === 'fulfilled' && /Verified 22 workers/.test(result.value)));
    for (const result of results) if (result.status === 'rejected') assert.match(result.reason.message, /changed|active|transaction|lock/);
    assert.ok(calls.length <= 10);
    assert.deepEqual(await nativeModels(root), [...efforts('6.10'), ...pins]);
    assert.match(await cli('--status'), /rollback to openai\/gpt-6\.2-astra#high/);
    await cli('--rollback');
    await cli('--auto');
    assert.deepEqual(await nativeModels(root), pool);
    await cli('--track', efforts('6.2').join(','));
    await cli('--pin', efforts('6.2')[1]!);
    await cli('--refresh');
    assert.deepEqual(await nativeModels(root), [efforts('6.10')[0], efforts('6.2')[1], ...pins]);
    await cli('--set', pool.join(','));
    assert.equal(await cli('--auto'), '');

    const current = ['openai/gpt-6.2-sol#high', 'xai/grok-4.7#high', 'opencode-go/grok-4.7#high',
        'opencode-go/deepseek-v4.1-flash#low', 'opencode-go/glm-5.3-flash#high', 'claude-agent/opus-5.5#xhigh', 'claude-agent/claude-sonnet-5-5#medium'];
    const successors = ['openai/gpt-6.3-sol#high', 'xai/grok-4.8#high', 'opencode-go/grok-4.10#high',
        'opencode-go/deepseek-v4.2-flash#low', 'opencode-go/glm-5.4-flash#high', 'claude-agent/opus-5.6#xhigh', 'claude-agent/claude-sonnet-5-6#medium'];
    const others = ['openai/gpt-7.0-astra#high', 'xai/grok-4.10#high', 'opencode-go/deepseek-v5.0-flash#high', 'claude-agent/fable-6.0#xhigh'];
    const references = [...current, ...successors, ...others];
    await writeFile(join(tmp, 'models'), JSON.stringify(references.map(ref => {
        const [providerID, id] = ref.split(/[\/#]/);
        return { ...model(id!), providerID, variants: ['low', 'medium', 'high', 'xhigh'].map(id => ({ id })) };
    })));
    const mixed = [...current, ...pins.slice(0, 2)];
    await cli('--set', mixed.join(','));
    for (const alias of pins.slice(0, 2)) await assert.rejects(cli('--track', alias), /Tracking requires/);
    await cli('--track', current.join(','));
    const providerPackages = { openai: 'fixture-openai', xai: 'fixture-xai', 'opencode-go': 'fixture-opencode-go', 'claude-agent': 'fixture-claude-agent' };
    const policy = { providerPackage: undefined, providerPackages, references, privateBenchmarkPassed: [...successors, ...others.filter(ref => !ref.startsWith('xai/'))] };
    await qualify({ ...policy, providerPackages: { ...providerPackages, xai: 'fixture-opencode-go' } });
    await assert.rejects(cli('--refresh'), /xai provider package/);
    await qualify(policy);
    assert.match(await cli('--preview'), /Skipped xai\/grok-4.10#high: no private benchmark/);
    assert.deepEqual(await nativeModels(root), mixed);
    await cli('--refresh');
    assert.deepEqual(await nativeModels(root), [...successors, ...pins.slice(0, 2)]);
    await cli('--rollback');
    await cli('--auto');
    assert.deepEqual(await nativeModels(root), mixed);
    await qualify({ ...policy, references: references.slice(1) });
    await assert.rejects(cli('--auto'), /lacks subscription-only qualification/);
    assert.ok((await requests()).every(path => ['/api/plugin/await-activation', '/api/provider', '/api/model', '/api/agent'].includes(path)));

    await cli('--set', pool.join(','));
    await cli('--track', efforts('6.2').join(','));
    const models = [...Array.from({ length: 2000 }, (_, i) => model(`other-${i}`)), model('gpt-6.2-astra'), model('gpt-6.10-astra'), model('gpt-6.9-astra')];
    await writeFile(join(tmp, 'models'), JSON.stringify(models));
    const auto = { expiresAt: undefined, durable: true, privateBenchmarkPassed: [], automaticBenchmarkProviders: ['openai'] };
    await qualify({ ...auto, durable: undefined });
    await assert.rejects(cli('--refresh'), /invalid subscription-only/);
    await qualify({ ...auto, automaticBenchmarkProviders: ['xai'] });
    await assert.rejects(cli('--refresh'), /invalid automatic benchmark/);
    await qualify(auto);
    assert.match(await cli('--preview'), /would benchmark/);
    assert.ok(!(await requests()).includes('/api/session'));
    const prompts = async () => (await requests()).filter(path => path.endsWith('/prompt')).length;
    assert.match(await cli('--refresh'), /6\.2-astra#medium -> openai\/gpt-6\.10-astra#medium/);
    assert.equal(await prompts(), 8);
    const sent = (await readFile(join(tmp, 'prompts'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(sent.map(p => p.model.variant), Array(8).fill('medium'));
    assert.deepEqual(sent.slice(0, 4).map(p => p.text), sent.slice(4).map(p => p.text));
    assert.doesNotMatch(JSON.stringify(sent.map(p => p.text)), /gpt-|benchmark|misleading|\bclean\b/i);
    const at = performance.now(), initial = (await requests()).length;
    const concurrent = await Promise.allSettled([cli('--auto'), cli('--auto')]);
    t.diagnostic(`Two concurrent automatic checks, 2003 models, 22 workers: ${(await requests()).length - initial} requests, ${Math.round(performance.now() - at)}ms`);
    assert.ok(concurrent.some(r => r.status === 'fulfilled' && /did not pass/.test(r.value)));
    await cli('--auto');
    assert.equal(await prompts(), 16);
    assert.deepEqual(await nativeModels(root), [efforts('6.10')[0], efforts('6.2')[1], ...pins]);
    await writeFile(join(tmp, 'models'), JSON.stringify([model('gpt-6.2-astra')]));
    assert.match(await cli('--auto'), /rollback and pin/);
    assert.deepEqual(await nativeModels(root), pool);
    await writeFile(join(tmp, 'models'), JSON.stringify(models));
    await cli('--auto');
    assert.deepEqual(await nativeModels(root), pool);
    await cli('--track', efforts('6.2')[0]!);
    await cli('--auto');
    assert.equal(await prompts(), 16);
    assert.equal((await nativeModels(root))[0], efforts('6.10')[0]);
    await writeFile(failure, 'quota');
    await qualify({ ...auto, references: [...qualification.references, ...efforts('8.0')] });
    await writeFile(join(tmp, 'models'), JSON.stringify([...models, model('gpt-8.0-astra')]));
    await cli('--pin', efforts('6.2')[1]!);
    assert.match(await cli('--refresh'), /incomplete benchmark/);
    await cli('--auto');
    assert.equal(await prompts(), 17);
    assert.equal((await nativeModels(root))[0], efforts('6.10')[0]);
    await writeFile(failure, 'revoke');
    await qualify({ ...auto, references: [...qualification.references, ...efforts('8.1')] });
    await writeFile(join(tmp, 'models'), JSON.stringify([...models, model('gpt-8.1-astra')]));
    await assert.rejects(cli('--auto'), /subscription-only qualification/);
    assert.equal(await prompts(), 18);
    assert.equal((await nativeModels(root))[0], efforts('6.10')[0]);
});
