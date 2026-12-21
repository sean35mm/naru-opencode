import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedResponseJson, fetchHostAgents, fetchHostCatalogue, fetchHostIntegrations, startHostServer } from './host-process.mjs';
import { parseCatalogueReference } from './native-reader-projection.mjs';
import { checkInventory, projectOc2NativeAgents, type NativePermissionRule, type NativeProjection } from './oc2-native-projection.mjs';
import { isPlainObject, isSafeOwner, isSafeRepo, validateAllowedKeys } from './validate.mjs';

export interface ReviewRoute { model: string; repositories: string[]; expiresAt?: string; subscriptionOnly: true; unattended?: boolean }
export type ReviewTrigger = 'manual' | 'poll' | 'benchmark';
export interface ReviewAnswer { text: string; sessionId: string; observedModel?: string; elapsedMs?: number }
interface Team { reviewers: ReviewRoute[]; files: ReadonlyMap<string, string> | undefined }
export type ReviewInference = (route: ReviewRoute, prompt: string, team?: Team) => Promise<ReviewAnswer & { children?: ReviewAnswer[] }>;
export class InsufficientReviewers extends Error {}

export function validRepository(name: unknown): name is string {
    if (typeof name !== 'string') return false;
    const [owner, repo, extra] = name.split('/');
    return isSafeOwner(owner) && isSafeRepo(repo) && repo !== '.' && repo !== '..' && extra === undefined;
}

// Only the family matters for independence. OpenCode supplies versions and efforts.
function familyOf(providerID: string, model: string) {
    if (providerID === 'openai' && model.startsWith('gpt-')) return 'gpt';
    if (providerID === 'claude-agent' && /^(?:claude-)?(?:opus|sonnet|haiku)(?:-|$)/.test(model)) return 'claude';
    if (['xai', 'opencode-go'].includes(providerID) && model.startsWith('grok-')) return 'grok';
    if (providerID === 'opencode-go' && model.startsWith('deepseek-')) return 'deepseek';
    if (providerID === 'opencode-go' && model.startsWith('glm-')) return 'glm';
}

export function reviewFamily(reference: string) {
    const { providerID, model, variant } = parseCatalogueReference(reference);
    const family = familyOf(providerID, model);
    if (!family || !variant) throw new Error('Expected a supported subscription review model with explicit effort');
    return family;
}

export function parseReviewRoute(raw: unknown): ReviewRoute {
    if (!isPlainObject(raw)) throw new Error('Expected a review route');
    validateAllowedKeys(raw, ['model', 'repositories', 'subscriptionOnly', 'expiresAt', 'unattended']);
    const { model, repositories, subscriptionOnly, expiresAt, unattended = false } = raw;
    if (typeof model !== 'string' || !Array.isArray(repositories) || !repositories.length || !repositories.every(validRepository)
        || subscriptionOnly !== true || (expiresAt !== undefined && (typeof expiresAt !== 'string'
            || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiresAt) || !Number.isFinite(Date.parse(expiresAt))))
        || typeof unattended !== 'boolean' || (unattended && !model.startsWith('opencode-go/')))
        throw new Error('Specify an approved subscription and repositories. Optional expiresAt must be UTC. Only Go supports unattended review.');
    reviewFamily(model);
    return { model, repositories, subscriptionOnly, ...(expiresAt ? { expiresAt } : {}), unattended };
}

export function blockedReason(route: ReviewRoute, models: Set<string>) {
    if (route.expiresAt !== undefined && !(Date.parse(route.expiresAt) > Date.now())) return 'Renew expired subscription approval';
    if (!models.has(route.model)) return 'Check the OpenCode subscription connection, model and effort';
}

export function selectReviewers(routes: ReviewRoute[], models: Set<string>, trigger: ReviewTrigger, repository?: string) {
    const selected: ReviewRoute[] = [], families = new Set<string>(), skipped: string[] = [];
    for (const route of routes) {
        if (trigger === 'poll' && !route.unattended) continue;
        if (trigger !== 'benchmark' && !route.repositories.some(r => r.toLowerCase() === repository?.toLowerCase())) continue;
        const family = reviewFamily(route.model);
        if (families.has(family)) continue;
        const reason = blockedReason(route, models);
        if (reason) { skipped.push(`${route.model}: ${reason}`); continue; }
        selected.push(route);
        families.add(family);
        if (selected.length === 3) break;
    }
    if (selected.length < 2) throw new InsufficientReviewers(['Need two eligible model families before review', ...skipped].join('; '));
    return { selected, skipped };
}

const permissions: NativePermissionRule[] = [{ action: '*', resource: '*', effect: 'deny' }];
type Host = Awaited<ReturnType<typeof startHostServer>>;

async function request(host: Host, path: string, method = 'GET', body?: object, signal = AbortSignal.timeout(10000)) {
    const response = await fetch(`${host.url}/api/${path}`, { method, signal, redirect: 'error',
        headers: { ...host.headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (response.status === 204) return;
    const result = await boundedResponseJson(response, 'OpenCode review request failed', 2 * 1024 * 1024);
    if (!isPlainObject(result)) throw new Error('Invalid OpenCode response');
    return result.data;
}

interface UpgradeHost { executable: string; provider: string; package: string }

async function availableModels(host: Host, cwd: string, upgrade?: UpgradeHost) {
    const catalogue = await fetchHostCatalogue(host.url, cwd, host.headers);
    if (upgrade && catalogue.providers.find(p => p.id === upgrade.provider)?.package !== upgrade.package)
        throw new Error('OpenCode benchmark provider package differs from the approved route');
    const integrations = await fetchHostIntegrations(host.url, cwd, host.headers);
    const providers = new Set<string>();
    for (const { id, connections } of integrations) {
        if (!Array.isArray(connections)) continue;
        // Claude Agent uses Claude Code's own login, which may have no OpenCode credential row.
        if (id === 'claude-agent' && !connections.length) providers.add(id);
        if (id === 'opencode-go' && connections.length) providers.add(id);
        if (['openai', 'xai', 'claude-agent'].includes(id) && connections.length
            && connections.every(c => c?.type === 'credential' && (c.method === 'oauth'
                || (id === 'claude-agent' && c.method === 'external')))) providers.add(id);
    }
    const models = new Set<string>();
    for (const entry of catalogue.entries ?? []) {
        if (entry.eligibility !== 'eligible' || !providers.has(entry.providerID) || !familyOf(entry.providerID, entry.id)) continue;
        if (upgrade && (entry.providerID !== upgrade.provider || !entry.stable || entry.upstreamModelID !== entry.id)) continue;
        for (const variant of entry.variantIDs) models.add(`${entry.reference}#${variant}`);
    }
    return models;
}

const sessionId = /^ses_[a-zA-Z0-9]{1,128}$/;

function matches(value: unknown, reference: string) {
    const { providerID, model, variant } = parseCatalogueReference(reference);
    return isPlainObject(value) && value.providerID === providerID && value.id === model && value.variant === variant;
}

// OpenCode returns newest first. A dispatch can go idle before the child result wakes Naru.
function transcript(messages: unknown, agent: string, reference: string, workers: NativeProjection['workers'], promptId?: string, evidence?: string) {
    if (!Array.isArray(messages) || messages.at(-1)?.type !== 'user' || (promptId && messages.at(-1).id !== promptId))
        throw new Error('Incomplete OpenCode review history');
    const children = new Map<string, string>(), completed = new Set<string>();
    const unread = new Set(evidence?.split('\n').map((line, i) => `${i + 1}: ${line}`));
    let stopped = false;
    for (const row of messages.slice(0, -1).reverse()) {
        if (row.type === 'idle' && row.outcome === 'succeeded' && stopped) continue;
        if (row.type === 'synthetic') {
            const meta = row.metadata;
            if (meta?.source !== 'subagent' || meta.state !== 'completed' || children.get(meta.agent) !== meta.childID
                || completed.has(meta.childID)) throw new Error('Unverified OpenCode worker completion');
            completed.add(meta.childID);
            stopped = false;
            continue;
        }
        if (row.type !== 'assistant' || stopped || row.agent !== agent || !matches(row.model, reference) || row.error
            || !Array.isArray(row.content) || !['tool-calls', 'stop'].includes(row.finish)) throw new Error('Incomplete or mismatched OpenCode review');
        stopped = row.finish === 'stop';
        let tools = 0;
        const inline: string[] = [];
        for (const part of row.content) {
            if (part.type === 'reasoning' || part.type === 'text') continue;
            if (part.type !== 'tool' || stopped) throw new Error('Unexpected OpenCode tool result');
            tools++;
            // Optional source lookups can fail. Only successful reads count toward worker coverage.
            const read = part.name === 'read' && (workers.length > 0 || agent !== 'naru');
            if (read && part.state?.status === 'error') continue;
            if (part.state?.status !== 'completed') throw new Error('Unexpected OpenCode tool result');
            const { input, metadata } = part.state;
            if (read) {
                if (typeof input.path === 'string' && /(?:^|\/)review\.txt$/.test(input.path) && !input.path.includes('source/')) {
                    for (const line of partContent(part.state.content)) unread.delete(line);
                }
                continue;
            }
            if (part.name !== 'subagent' || !workers.some(w => w.name === input.agent) || completed.size || children.has(input.agent)
                || input.sessionID || typeof metadata?.sessionID !== 'string' || !sessionId.test(metadata.sessionID)
                || !['running', 'completed'].includes(metadata.status) || [...children.values()].includes(metadata.sessionID))
                throw new Error('Unexpected OpenCode delegation');
            children.set(input.agent, metadata.sessionID);
            if (metadata.status === 'completed') inline.push(metadata.sessionID);
        }
        // Inline hosts expose results to the next assistant turn. Both calls must precede that turn.
        for (const id of inline) completed.add(id);
        if (!stopped && !tools) throw new Error('Missing OpenCode tool call');
    }
    if (messages[0]?.type !== 'idle') return;
    if (children.size !== workers.length) throw new Error('Naru did not dispatch both independent reviewers');
    if (completed.size !== children.size) return;
    if (unread.size) throw new Error('Worker did not read all frozen evidence');
    const parts = messages[1]?.content?.filter((p: { type: string }) => p.type === 'text');
    if (!stopped || parts?.length !== 1 || typeof parts[0].text !== 'string' || !parts[0].text.trim()) throw new Error('Expected one final OpenCode review');
    return { text: parts[0].text as string, children };
}

function partContent(content: unknown): string[] {
    if (!Array.isArray(content)) return [];
    return content.flatMap(p => p.type === 'text' && typeof p.text === 'string' ? p.text.split('\n') : []);
}

function workerEvidence(prompt: string) {
    return prompt.replace(/(.{1200})(?=.)/gu, '$1\n');
}

async function infer(host: Host, route: ReviewRoute, prompt: string, workers: NativeProjection['workers']) {
    if (!prompt.trim() || Buffer.byteLength(prompt) > 512 * 1024) throw new Error('Invalid review evidence size');
    const { providerID, model: id, variant } = parseCatalogueReference(route.model);
    // Session permissions would override the workers' own narrower grants.
    const session = await request(host, 'session', 'POST', { title: 'Review', agent: 'naru', model: { providerID, id, variant } });
    if (!isPlainObject(session) || typeof session.id !== 'string' || !sessionId.test(session.id)) throw new Error('Invalid OpenCode session');
    const path = `session/${session.id}`;
    try {
        if (session.agent !== 'naru' || !matches(session.model, route.model)) throw new Error('OpenCode changed the review agent, model or effort');
        const start = Date.now(), signal = AbortSignal.timeout(workers.length ? 600_000 : 300_000);
        const submitted = await request(host, `${path}/prompt`, 'POST', { text: prompt });
        if (!isPlainObject(submitted) || submitted.sessionID !== session.id || typeof submitted.id !== 'string') throw new Error('OpenCode rejected review');
        while (true) {
            await request(host, `experimental/${path}/wait`, 'POST', undefined, signal);
            const messages = await request(host, `${path}/message`);
            if (Array.isArray(messages) && messages[0]?.type !== 'idle') { await delay(500, undefined, { signal }); continue; }
            const answer = transcript(messages, 'naru', route.model, workers, submitted.id);
            if (!answer) { await delay(1000, undefined, { signal }); continue; }
            const children = [];
            for (const { name, reference } of workers) {
                const childID = answer.children.get(name)!;
                const child = await request(host, `session/${childID}`);
                if (!isPlainObject(child) || child.id !== childID || child.parentID !== session.id || child.agent !== name
                    || !matches(child.model, reference) || child.outcome !== 'succeeded' || !isPlainObject(child.time)
                    || typeof child.time.idle !== 'number' || typeof child.time.created !== 'number') throw new Error('Unverified OpenCode child session');
                const report = transcript(await request(host, `session/${childID}/message`), name, reference, [], undefined, workerEvidence(prompt));
                if (!report) throw new Error('Incomplete OpenCode worker');
                children.push({ text: report.text, sessionId: childID, observedModel: reference, elapsedMs: child.time.idle - child.time.created });
            }
            return { text: answer.text, sessionId: session.id, observedModel: route.model, elapsedMs: Date.now() - start, children };
        }
    } finally { await request(host, path, 'DELETE'); }
}

async function isolatedHost<T>(run: (models: Set<string>, host: Host, workers: NativeProjection['workers']) => Promise<T>, upgrade?: UpgradeHost,
    team?: Team, prompt?: string) {
    const root = await mkdtemp(join(tmpdir(), 'naru-review-'));
    const cwd = join(root, 'work'), config = join(root, 'config');
    let host: Host | undefined;
    try {
        await mkdir(cwd);
        await mkdir(join(config, 'opencode'), { recursive: true });
        // Use the installed coordinator's judgment without importing its interactive tool grants.
        const references = team?.reviewers.map(r => r.model) ?? [];
        const { agents, workers } = projectOc2NativeAgents(references);
        const naru = agents.naru!;
        const skill = await readFile(new URL('../oc2-native-plugin/skills/naru-review/SKILL.md', import.meta.url), 'utf8');
        naru.system += `\n\n${skill}`;
        naru.permissions = [...permissions];
        if (team && prompt) {
            const reads: NativePermissionRule[] = [{ action: 'read', resource: 'review.txt', effect: 'allow' }];
            if (team.files) reads.push({ action: 'read', resource: 'source/**', effect: 'allow' }, { action: 'read', resource: 'source', effect: 'allow' });
            naru.permissions.push(...reads);
            naru.system += `\nDispatch both named workers once in parallel in the same turn. Give complementary angles without suggesting a verdict. Each has the complete assignment and evidence in review.txt.
If either worker is still running, immediately reply with the single word WAITING. OpenCode delivers background results between turns. Repeat WAITING if only one result has arrived. This interim reply is separate from the final JSON.
After both results arrive, resolve their claims against the evidence. Preserve the path and exact body of confirmed blockers. Return the requested JSON yourself. No delivery.`;
            for (const { name } of workers) {
                naru.permissions.push({ action: 'subagent', resource: name, effect: 'allow' });
                const worker = agents[name]!;
                worker.permissions = [...permissions, ...reads];
                worker.system += `\n\n${skill}\nRead review.txt in full for your independent review assignment, frozen evidence and required JSON response. Review all paths regardless of your assigned angle.`;
            }
            // Keep untrusted patch text out of OpenCode's interpolated configuration.
            await writeFile(join(cwd, 'review.txt'), workerEvidence(prompt));
            for (const [path, text] of team.files ?? []) {
                const file = join(cwd, 'source', path);
                await mkdir(dirname(file), { recursive: true });
                await writeFile(file, text, { flag: 'wx' });
            }
        }
        await writeFile(join(config, 'opencode/opencode.json'), JSON.stringify({ update: 'disable', share: 'disabled', snapshots: false, permissions, agents }));
        // Keep OpenCode's account store, but never load checkout instructions, personal plugins or GitHub credentials from the shell.
        // Claude Code uses USER to find the signed-in account in macOS Keychain.
        const { HOME, USER, PATH, XDG_DATA_HOME, XDG_STATE_HOME, OPENCODE_DB, OPENCODE_API_KEY, CLAUDE_CONFIG_DIR } = process.env;
        host = await startHostServer(upgrade?.executable ?? 'opencode', cwd, { HOME, USER, PATH, XDG_DATA_HOME, XDG_STATE_HOME, OPENCODE_DB, OPENCODE_API_KEY,
            CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: config, OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_DISABLE_AUTOUPDATE: 'true' }, 'catalogue');
        const models = await availableModels(host, cwd, upgrade);
        if (team) checkInventory(await fetchHostAgents(host.url, cwd, host.headers), agents);
        return await run(models, host, workers);
    } finally {
        host?.stop();
        await rm(root, { recursive: true, force: true });
    }
}

export async function withReviewHost<T>(run: (models: Set<string>, inferReview: ReviewInference) => Promise<T>, upgrade?: UpgradeHost) {
    return isolatedHost((models, host) => run(models, async (route, prompt, team) => {
        const execute = async (available: Set<string>, server: Host, workers: NativeProjection['workers']) => {
            for (const selected of [route, ...team?.reviewers ?? []]) {
                const reason = blockedReason(selected, available);
                if (reason) throw new Error(reason);
            }
            return infer(server, route, prompt, workers);
        };
        return team ? isolatedHost(execute, upgrade, team, prompt) : execute(models, host, []);
    }), upgrade);
}
