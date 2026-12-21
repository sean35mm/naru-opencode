import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assessReview } from '../tools/naru-lib/automatic-review.mjs';
import { nodeSpawner } from '../tools/naru-lib/host-process.mjs';
import { loadReviewCheckout } from '../tools/naru-lib/review-checkout.mjs';
import { evaluate, prepareEvaluation } from '../tools/naru-lib/review-evaluation.mjs';
import { parseReviewRoute } from '../tools/naru-lib/review-inference.mjs';

const a = 'opencode-go/deepseek-v4.1-flash#high', b = 'opencode-go/glm-5.3-flash#high', c = 'opencode-go/grok-4.7#high';
const repository = 'org/app', path = 'src/pay.js';
function settings() {
    return { account: 'tester', repositories: [repository], reviewers: [a, b, c].map(model => parseReviewRoute({
        model, repositories: ['Org/App'], subscriptionOnly: true, expiresAt: new Date(Date.now() + 60000).toISOString(),
    })) };
}
function answer(...claims: string[]) {
    return { complete: true, reviewedPaths: [path], summary: 'Private assessment',
        objectiveAssessment: { source: 'pull-request', status: 'met', confidence: 'High', summary: 'Checked', rationale: 'Checked code' },
        findings: claims.map(body => ({ path, body, priority: 'P1', severity: 'High', confidence: 'High' })) };
}
const item = { repository, number: 42, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
    objective: { title: 'Update pricing', body: 'Use current prices' }, files: [{ path, status: 'modified', patch: '-old\n+new' }],
    verifiedBlockers: [{ path, body: 'quantity' }, { path, body: 'discount' }],
    production: { verdict: 'blocking', elapsedMs: 123, findings: [{ path, body: 'Historical discount issue' }] },
    replay: { [a]: answer('Quantity ignored'), [b]: answer(), [`0:${b}`]: { ...answer('Quantity ignored'), summary: 'Private reasoning' }, [`1:${c}`]: { complete: false } } };
const pairs = [[a, b], [a, b, c]];

test('checkout pins source, isolates each investigation and removes the workspace even on failure', async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'naru-fixture-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
    git('init', '-q', '--template=');
    writeFileSync(join(cwd, 'caller.js'), 'first\ncharge(quantity)\nlast\n');
    writeFileSync(join(cwd, '.hook'), 'hidden source');
    writeFileSync(join(cwd, '.env'), 'charge(hidden)');
    writeFileSync(join(cwd, 'secrets.json'), 'charge(private)');
    symlinkSync('secrets.json', join(cwd, 'link.js'));
    git('add', '.');
    git('update-index', '--chmod=+x', '.hook');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'fixture');
    const headSha = git('rev-parse', 'HEAD');
    writeFileSync(join(cwd, 'caller.js'), 'not committed');
    const spawn = nodeSpawner(env);
    const roots = new Set<string>();
    const load = (sha: string) => loadReviewCheckout(repository, sha, (args, options) => {
        roots.add(options!.cwd!);
        return spawn(args.map(arg => arg === 'https://github.com/org/app.git' ? cwd : arg), options);
    });
    const checkout = await load(headSha);
    await assert.rejects(load('f'.repeat(40)), /fetch/);
    assert.equal(roots.size, 2);
    for (const root of roots) assert.equal(existsSync(root), false);
    assert.deepEqual([...checkout.files], [['caller.js', 'first\ncharge(quantity)\nlast\n']]);
    assert.equal(checkout.modes.get('caller.js'), '100644');
    const files = [...item.files, { path: '.hook', status: 'added', patch: '+run' }];
    const plan = prepareEvaluation({ pairs, cases: [{ ...item, headSha, files }] }, settings());
    const input = { ...plan.cases[0]!.input, checkout };
    const routes = plan.pairs[0]!;
    const stale = await assessReview({ ...input, checkout: { ...checkout, headSha: item.headSha } }, routes, 'private', 'tester', async () => assert.fail());
    assert.equal(stale.status, 'held');
    const response = (obj: ReturnType<typeof answer>) => ({ text: JSON.stringify({ ...obj, reviewedPaths: [path, '.hook'] }), sessionId: 'session' });
    const result = await assessReview(input, routes, 'private', 'tester', async (route, prompt, team) => {
        assert.equal(team?.files, checkout.files);
        assert.match(prompt, /"path":"\.hook"[^}]*"headGitMode":"100755"/);
        assert.doesNotMatch(prompt, /caller\.js|hidden source|charge\(quantity\)/);
        return { ...response(answer('Quantity ignored')), children: [response(answer('Quantity ignored')), response(answer())] };
    });
    assert.equal(result.status, 'private');
    assert.doesNotMatch(JSON.stringify(result), /charge\(quantity\)/);
});

test('a matching pair cannot bypass a missing or malformed native decision', async () => {
    const plan = prepareEvaluation({ pairs, cases: [item] }, settings());
    const calls: string[] = [];
    const report = await evaluate(plan, false, { models: plan.models, infer: async route => {
        calls.push(route.model);
        const child = { text: JSON.stringify(answer('Quantity ignored')), sessionId: 'fixture' };
        return calls.length === 1 ? { ...child, children: [child, child], text: 'invalid output' } : child;
    } });
    assert.deepEqual(calls, [b, c]);
    assert.deepEqual(report.cases[0]!.pairs.map(p => p.verdict), ['held', 'held']);
});

test('standard discovery retains nonblocking bugs privately without counting them as blockers', async () => {
    const plan = prepareEvaluation({ pairs, cases: [item] }, settings());
    const minor = answer('Alternate mode rejects valid input');
    minor.findings[0]!.priority = 'P2';
    minor.findings[0]!.severity = 'Medium';
    const report = await evaluate(plan, true, { models: plan.models, infer: async (route, prompt) => {
        assert.match(prompt, /including nonblocking/);
        const child = { text: JSON.stringify(minor), sessionId: 'fixture' };
        return { ...child, children: [child, child] };
    } });
    assert.deepEqual(report.cases[0]!.pairs.map(p => p.verdict), ['clear', 'clear']);
    assert.match(JSON.stringify(report.cases[0]!.pairs[0]!.coordinator), /Alternate mode/);
});

test('offline replay counts missed defects, wrong claims and holds separately and keeps prose private by default', async () => {
    const clean = { ...item, number: 43, verifiedBlockers: [], production: { verdict: 'clear', elapsedMs: 1, findings: [] } };
    const plan = prepareEvaluation({ pairs, cases: [item, clean] }, settings());
    const report = await evaluate(plan, false);
    assert.equal(report.mode, 'replay');
    assert.deepEqual(report.production, { verifiedHits: 1, misses: 1, falsePositives: 0, holds: 0, elapsedMs: 124 });
    assert.deepEqual([...report.reviewers, ...report.pairs].map(r => [r.verifiedHits, r.misses, r.falsePositives, r.holds]),
        [[1, 1, 1, 0], [0, 2, 0, 0], [1, 1, 1, 0], [0, 0, 0, 2]]);
    assert.doesNotMatch(JSON.stringify(report), /private|quantity|discount|pay.js|pricing|org\/app|offline/i);
    assert.match(JSON.stringify(await evaluate(plan, true)), /Private reasoning/);
});

test('isolates teams and never credits the wrong issue on the right path', async () => {
    const plan = prepareEvaluation({ pairs: [...pairs, [a, c]], cases: [item] }, settings());
    const prompts: string[] = [];
    const report = await evaluate(plan, false, { models: plan.models, infer: async (route, prompt) => {
        prompts.push(prompt);
        const child = { text: JSON.stringify(answer('Wrong issue')), sessionId: 'private' };
        return { ...child, children: [child, child] };
    } });
    assert.equal(prompts.length, 3);
    assert.equal(new Set(prompts.filter(prompt => !prompt.includes('Wrong issue'))).size, 1);
    for (const prompt of prompts) {
        assert.doesNotMatch(prompt, /discount|quantity|Historical|org\/app|Private reasoning/i);
        assert.equal(prompt.split('\nEvidence:\n')[1], plan.cases[0]!.input.evidence);
    }
    assert.deepEqual(report.pairs.map(r => [r.misses, r.falsePositives]), [[2, 1], [2, 1], [2, 1]]);
});

test('preflights every case and challenger, then checks expiry again at inference', async () => {
    const raw = { pairs, cases: [item] };
    assert.throws(() => prepareEvaluation({ pairs, cases: [item, { ...item, repository: 'other/app' }] }, settings()), /not approved/);
    assert.throws(() => prepareEvaluation({ pairs: [[a, a]], cases: [item] }, settings()), /independent/);
    assert.throws(() => prepareEvaluation({ pairs, cases: [{ ...item, objective: { ...item.objective, answer: 'hint' } }] }, settings()), /unknown fields/);
    const config = settings();
    config.reviewers[2]!.repositories = ['other/app'];
    assert.throws(() => prepareEvaluation(raw, config), /not approved/);
    const plan = prepareEvaluation(raw, settings());
    const calls: string[] = [];
    const report = await evaluate(plan, false, { models: plan.models, infer: async route => {
        calls.push(route.model);
        plan.pairs[1]![2]!.expiresAt = new Date(0).toISOString();
        return { text: JSON.stringify(route.model === a ? answer('Quantity ignored') : answer()), sessionId: 'test' };
    } });
    assert.deepEqual(calls, [b]);
    assert.equal(report.pairs[1]!.holds, 1);
});
