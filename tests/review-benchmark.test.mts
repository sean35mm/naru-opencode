import assert from 'node:assert/strict';
import test from 'node:test';
import { runBenchmark } from '../tools/naru-lib/review-benchmark.mjs';
import type { ReviewRoute } from '../tools/naru-lib/review-inference.mjs';

const routes: ReviewRoute[] = ['opencode-go/deepseek-v4.1-flash#high', 'opencode-go/glm-5.3-flash#high']
    .map(model => ({ model, repositories: ['org/app'], subscriptionOnly: true, expiresAt: new Date(Date.now() + 60000).toISOString() }));
const reply = (value: unknown) => ({ text: JSON.stringify(value), sessionId: 'private-session' });

function review(path: string, block: boolean) {
    return reply({ complete: true, reviewedPaths: [path], summary: 'Private summary',
        objectiveAssessment: { source: 'pull-request', status: 'met', confidence: 'High', summary: 'Checked', rationale: 'Checked code' },
        findings: block ? [{ path, priority: 'P1', severity: 'High', confidence: 'High', body: 'Proposed blocker' }] : [] });
}

test('blind reviews use the same evidence and score independent passes separately from Naru', async () => {
    const prompts: string[] = [];
    const report = await runBenchmark(routes, async (route, prompt, team) => {
        prompts.push(prompt);
        const { files: [{ path }] } = JSON.parse(prompt.split('\nEvidence:\n')[1]!);
        assert.deepEqual(team?.reviewers, routes);
        return { ...review(path, path === 'src/invoice.js'), children: [review(path, path === 'src/invoice.js'), review(path, path === 'src/archive.js')] };
    });
    assert.equal(prompts.length, 4);
    assert.ok(report.cases.every(c => c.coordinator));
    for (const prompt of prompts) {
        const evidence = JSON.parse(prompt.split('\nEvidence:\n')[1]!);
        assert.deepEqual(Object.keys(evidence).sort(), ['feedback', 'files', 'objective']);
        assert.deepEqual(Object.keys(evidence.files[0]).sort(), ['patch', 'path', 'status']);
        assert.deepEqual(Object.keys(evidence.objective).sort(), ['body', 'title']);
        assert.doesNotMatch(JSON.stringify(evidence), /regression|misleading|\bclean\b|benchmark/i);
    }
    assert.equal(new Set(prompts.filter(prompt => !prompt.includes('Reports:'))).size, 4);
    assert.deepEqual(report.reviewers.map(r => [r.model, r.misses, r.falsePositives, r.holds]), [
        [routes[0]!.model, 1, 0, 0], [routes[1]!.model, 2, 1, 0],
    ]);
    assert.deepEqual(report.cases.map(c => [c.kind, c.combined.verdict]), [
        ['regression', 'blocking'], ['clean', 'clear'], ['misleading', 'clear'], ['regression', 'clear'],
    ]);
    assert.deepEqual([report.combined.misses, report.combined.falsePositives, report.combined.holds], [1, 0, 0]);
    assert.ok([report.combined, ...report.reviewers].every(r => Number.isFinite(r.elapsedMs) && r.elapsedMs >= 0));
    assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
    assert.doesNotMatch(JSON.stringify(report), /private-session|Private summary|unused|Proposed blocker/);
});

test('Naru receives both independent reports once and can use a separate family', async () => {
    const third = { ...routes[0]!, model: 'opencode-go/grok-4.7#high' };
    for (const pool of [routes, [...routes, third]]) {
        const report = await runBenchmark(pool, async (route, prompt, team) => {
            const { files: [{ path }] } = JSON.parse(prompt.split('\nEvidence:\n')[1]!);
            assert.deepEqual(team?.reviewers, routes);
            const answer = review(path, true);
            return { ...answer, children: [answer, { ...answer, text: answer.text.replace('Proposed blocker', 'Different issue on the same path') }] };
        });
        for (const result of report.cases) {
            assert.equal(result.combined.verdict, 'blocking');
            assert.equal(result.coordinator?.model, pool.at(-1)!.model);
        }
    }
});

test('a private coordinator can resolve a partial report, but failures and unresolved cases hold', async () => {
    const report = await runBenchmark(routes, async (route, prompt) => {
        const { files: [{ path }] } = JSON.parse(prompt.split('\nEvidence:\n')[1]!);
        if (path === 'src/invoice.js') throw new Error('private error');
        const final = path === 'src/queue.js' ? reply({ complete: false }) : review(path, path === 'src/archive.js');
        return { ...final, children: [path === 'src/delivery.js' ? reply({ complete: false }) : review(path, true), review(path, false)] };
    });
    assert.deepEqual(report.reviewers.map(r => r.holds), [2, 1]);
    assert.equal(report.cases[0]!.reviewers[0]!.elapsedMs, null);
    assert.deepEqual(report.cases.map(c => c.combined.verdict), ['held', 'clear', 'blocking', 'held']);
    assert.deepEqual([report.combined.misses, report.combined.falsePositives, report.combined.holds], [0, 1, 2]);
    assert.doesNotMatch(JSON.stringify(report), /private error/);
});
