import assert from 'node:assert/strict';
import test from 'node:test';
import { projectOc2NativeAgents } from '../tools/naru-lib/oc2-native-projection.mjs';

const FULL_PERMISSIONS = [{ action: '*', effect: 'allow', resource: '*' }];
const WORKER_PERMISSIONS = [
    ...FULL_PERMISSIONS,
    { action: 'naru-github-post-review', effect: 'deny', resource: '*' },
    { action: 'naru-worktree', effect: 'deny', resource: '*' },
];

test('native projection lists every exact worker and hides coordinator-only tools without pinning the parent', () => {
    const references = ['fixture/team/alpha#high', 'fixture/team/alpha#low', 'other/model'];
    const projection = projectOc2NativeAgents(references);
    assert.deepEqual(projection.workers, projectOc2NativeAgents(references).workers);
    assert.equal(projection.workers.length, references.length);
    assert.equal(new Set(projection.workers.map(worker => worker.name)).size, references.length);
    assert.deepEqual(Object.keys(projection.agents).sort(), ['naru', ...projection.workers.map(worker => worker.name)].sort());
    for (const [index, { name, reference }] of projection.workers.entries()) {
        const agent = projection.agents[name]!;
        assert.match(name, /^naru-worker-/);
        assert.ok(name.length <= 64);
        assert.equal(reference, references[index]);
        assert.equal(agent.mode, 'subagent');
        assert.equal('hidden' in agent, false);
        assert.deepEqual(agent.model, index === 2 ? { providerID: 'other', model: 'model' } : { providerID: 'fixture', model: 'team/alpha', variant: index === 0 ? 'high' : 'low' });
        assert.equal(agent.description, reference);
        assert.ok(projection.agents.naru!.system.split('\n').includes(`- ${name}: ${reference}`));
        assert.deepEqual(agent.permissions, WORKER_PERMISSIONS);
        assert.match(agent.system, /do not ask the user to approve routine in-scope tool use/);
        assert.match(agent.system, /assignment.*determines whether you investigate, check, edit, or review/);
        assert.match(agent.system, /normally remain a leaf unless explicitly asked/);
        assert.match(agent.system, /harmless read.*never edit to probe access/);
        assert.match(agent.system, /changed paths and actual check results/);
        assert.match(agent.system, /reviews, stay read-only.*counterevidence.*No supported findings/);
    }
    assert.equal(projection.agents.naru!.model, undefined);
    assert.deepEqual(projection.agents.naru!.permissions, FULL_PERMISSIONS);
    assert.match(projection.agents.naru!.system, /do not ask the user to approve routine in-scope tool use/);
    assert.match(projection.agents.naru!.system, /user chooses your model and effort/);
    assert.match(projection.agents.naru!.system, /delegate them in parallel/);
    assert.match(projection.agents.naru!.system, /routine or tightly coupled work directly/);
    assert.match(projection.agents.naru!.system, /one owner per file or contract/);
    assert.match(projection.agents.naru!.system, /integrated checks after relevant writes finish/);
    assert.match(projection.agents.naru!.system, /never bypass a host permission denial/i);
    const [long] = projectOc2NativeAgents(['opencode-go/deepseek-v4.1-flash#high']).workers;
    assert.match(long!.name, /^naru-worker-opencode-go-deepseek-v4-1-flash-high-[0-9a-f]{10}$/);
});

test('coordinator separates independent first passes, challenges and observable assignment outcomes', () => {
    const { agents } = projectOc2NativeAgents(['fixture/model#low', 'other/model#high']);
    const prompt = agents.naru!.system;
    assert.match(prompt, /original success criterion.*target revision.*dry-run limits.*expected proof/);
    assert.match(prompt, /different model families.*same model count as one perspective/);
    assert.match(prompt, /fresh sessions.*withhold preferred explanations and other verdicts/);
    assert.match(prompt, /change approval.*counterexample.*never votes/);
    assert.match(prompt, /child session ID and assignment round/);
    assert.match(prompt, /running receipt.*does not establish success/);
    assert.match(prompt, /wait for notification, do not poll child sessions/);
    assert.match(prompt, /pending or unobservable outcomes/);
    assert.match(prompt, /tool or permission failures.*temporary capacity limits.*reasoning errors/);
    assert.match(prompt, /plan, privacy or account reasons.*exclude that exact reference/);
});

test('coordinator makes explicit pooled-model requests dispatch instructions rather than preferences', () => {
    const { agents } = projectOc2NativeAgents(['fixture/model#low', 'fixture/model#high']);
    const prompt = agents.naru!.system;
    assert.match(prompt, /requires dispatch even for a routine task.*Questions about models and pool changes alone do not/);
    assert.match(prompt, /friendly names.*provider, model or version remains ambiguous, ask which before dispatch/);
    assert.match(prompt, /Honor a specified effort exactly; if omitted, choose a configured effort for that model/);
    assert.match(prompt, /missing, report it without substitution/);
    assert.match(prompt, /Never bypass the pool.*model override.*mismatched continuation or paid fallback/);
    assert.match(prompt, /general only for a deliberately unpinned assignment/);
    assert.match(prompt, /model and effort together by exact worker name/);
    assert.match(prompt, /Do not infer quality, speed or cost.*list order.*one success/);
    assert.match(prompt, /Never spend calls to rotate models/);
});

test('native projection rejects malformed, duplicate, and oversized pools', () => {
    assert.throws(() => projectOc2NativeAgents(['missing-provider']), /Invalid enrolled catalogue reference/);
    assert.throws(() => projectOc2NativeAgents(['fixture/model', 'fixture/model']), /Duplicate native model reference/);
    assert.throws(() => projectOc2NativeAgents(Array.from({ length: 33 }, (_, index) => `fixture/model-${index}`)), /at most 32/);
});

test('explicit instruction snapshots cannot grant authorization or override host permissions', () => {
    const instructions = { sourcePath: '/home/user/instructions.md', canonicalPath: '/home/user/instructions.md', text: 'Prefer focused checks.', sha256: 'a'.repeat(64), byteLength: 22 };
    const projection = projectOc2NativeAgents(['fixture/model'], instructions);
    for (const agent of Object.values(projection.agents)) {
        assert.match(agent.system, /Global instructions snapshot sha256 a{64}/);
        assert.match(agent.system, /Prefer focused checks/);
        assert.match(agent.system, /preferences, not authorization/);
        assert.deepEqual(agent.permissions, agent.mode === 'primary' ? FULL_PERMISSIONS : WORKER_PERMISSIONS);
    }
});
