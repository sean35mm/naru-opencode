import { createHash } from 'node:crypto';
import { assessReview } from './automatic-review.mjs';
import { loadReviewCheckout } from './review-checkout.mjs';
import { blockedReason, reviewFamily, validRepository, type ReviewInference, type ReviewRoute } from './review-inference.mjs';
import type { reviewSettings } from './review-settings.mjs';
import { isApprovalBlocker, type ReviewPayloadV5 } from './review.mjs';
import { assertPlainObject, is40HexSha, isNonNegativeInteger, isPositiveInteger, isSafeRelativePath, stripSecrets, validateAllowedKeys, validateStringEnum } from './validate.mjs';

type Settings = NonNullable<Awaited<ReturnType<typeof reviewSettings>>>;
type Evidence = Parameters<typeof assessReview>[0];
type Verdict = 'blocking' | 'clear' | 'held';
type Claim = { path: string; body: string };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function frozenCase(raw: unknown) {
    assertPlainObject(raw, 'case');
    validateAllowedKeys(raw, ['repository', 'number', 'baseSha', 'headSha', 'objective', 'files', 'verifiedBlockers', 'production', 'replay']);
    const { repository, number, baseSha, headSha, objective, files, production, replay } = raw;
    if (!validRepository(repository) || !isPositiveInteger(number) || !is40HexSha(baseSha) || !is40HexSha(headSha)
        || headSha.toLowerCase() === baseSha.toLowerCase()) throw new Error('Expected a frozen PR and distinct base/head SHAs');
    assertPlainObject(objective, 'objective');
    validateAllowedKeys(objective, ['title', 'body']);
    if (typeof objective.title !== 'string' || !objective.title.trim() || typeof objective.body !== 'string') throw new Error('Invalid objective');
    if (!Array.isArray(files) || !files.length || files.length > 100) throw new Error('Expected 1–100 complete patches');
    const paths = files.map(file => {
        assertPlainObject(file, 'file');
        validateAllowedKeys(file, ['path', 'status', 'patch']);
        validateStringEnum(file.status, ['added', 'removed', 'modified', 'renamed'], 'status');
        if (!isSafeRelativePath(file.path) || typeof file.patch !== 'string' || !file.patch.trim()) throw new Error('Invalid file or patch');
        return file.path;
    });
    if (new Set(paths).size !== paths.length) throw new Error('Duplicate patch');
    const feedback = { reviews: [], 'review-comments': [], 'issue-comments': [] };
    const evidence = JSON.stringify({ objective, files, feedback }, (_, value) => {
        if (typeof value === 'string' && stripSecrets(value) !== value) throw new Error('Redact evidence before evaluation');
        return value;
    });
    if (Buffer.byteLength(evidence) > 100 * 1024) throw new Error('Evidence exceeds 100 KiB');
    const evidenceDigest = digest(evidence), feedbackDigest = digest(JSON.stringify(feedback));
    const [owner, repo] = repository.toLowerCase().split('/') as [string, string];
    const input: Evidence = {
        target: { owner, repo, number }, author: 'author', evidence,
        snapshot: { id: `naru-snap-${evidenceDigest}`, baseSha, headSha, diffBaseSha: baseSha, headOwner: owner, headRepo: repo,
            evidenceDigest, feedbackDigest, warnings: [] },
        coverage: { ledger: paths.map(path => ({ path, status: 'reviewed', evidence: 'current-patch' })),
            fileBatches: [{ paths, batchDigest: evidenceDigest }], recoveryBatches: [{ paths, recoveryBatchDigest: evidenceDigest }],
            feedbackPages: [], feedbackAcknowledged: true, feedbackDigest },
    };
    function claims(items: unknown): Claim[] {
        if (!Array.isArray(items)) throw new Error('Expected blocker list');
        return items.map(item => {
            assertPlainObject(item, 'blocker');
            validateAllowedKeys(item, ['path', 'body']);
            const { path, body } = item;
            if (typeof path !== 'string' || !paths.includes(path) || typeof body !== 'string' || !body.trim()) throw new Error('Invalid blocker');
            return { path, body };
        });
    }
    const truth = claims(raw.verifiedBlockers);
    if (new Set(truth.map(c => JSON.stringify([c.path, c.body.toLowerCase()]))).size !== truth.length) throw new Error('Duplicate verified blocker');
    assertPlainObject(production, 'production');
    validateAllowedKeys(production, ['verdict', 'elapsedMs', 'findings']);
    const { verdict, elapsedMs } = production, findings = claims(production.findings);
    validateStringEnum(verdict, ['blocking', 'clear', 'held'] as const, 'production verdict');
    if (!isNonNegativeInteger(elapsedMs) || (verdict === 'blocking') !== !!findings.length) throw new Error('Invalid production result');
    if (replay !== undefined) assertPlainObject(replay, 'replay');
    return { repository: repository.toLowerCase(), input, truth, production: { verdict, elapsedMs, findings }, replay };
}

function checkRoute(route: ReviewRoute, repository: string, models: Set<string>) {
    if (!route.repositories.some(name => name.toLowerCase() === repository)) throw new Error(`Repository not approved for ${route.model}`);
    const reason = blockedReason(route, models);
    if (reason) throw new Error(`${route.model}: ${reason}`);
}

export function prepareEvaluation(raw: unknown, settings: Settings) {
    assertPlainObject(raw, 'evaluation');
    validateAllowedKeys(raw, ['pairs', 'cases']);
    if (!Array.isArray(raw.pairs) || !raw.pairs.length || !Array.isArray(raw.cases) || !raw.cases.length) throw new Error('Specify pairs and cases');
    const pairs = raw.pairs.map(pair => {
        if (!Array.isArray(pair) || pair.length < 2 || pair.length > 3) throw new Error('Expected two reviewers and an optional coordinator');
        const routes = pair.map(model => {
            const route = settings.reviewers.find(r => r.model === model);
            if (!route) throw new Error('Model absent from review settings');
            return route;
        });
        if (new Set(routes.map(r => reviewFamily(r.model))).size !== routes.length) throw new Error('Use independent model families');
        return routes;
    });
    const cases = raw.cases.map(frozenCase);
    const models = new Set(settings.reviewers.map(r => r.model));
    const revisions = new Set<string>();
    for (const { repository, input } of cases) {
        if (!settings.repositories.includes(repository)) throw new Error('Repository not approved in review settings');
        const key = `${repository}#${input.target.number}@${input.snapshot.headSha.toLowerCase()}`;
        if (revisions.has(key)) throw new Error('Duplicate frozen PR');
        revisions.add(key);
        for (const route of pairs.flat()) checkRoute(route, repository, models);
    }
    return { cases, pairs, models, account: settings.account };
}

function totals() {
    return { verifiedHits: 0, misses: 0, falsePositives: 0, holds: 0, elapsedMs: 0 };
}

function score(total: ReturnType<typeof totals>, truth: Claim[], verdict: Verdict, elapsedMs: number,
    findings: { path?: string | undefined; body: string }[], details: boolean) {
    // Count each verified defect once even when both reviewers report it.
    const hits = new Set<number>();
    let falsePositives = 0;
    for (const finding of findings) {
        const matches = truth.flatMap((cue, i) => cue.path === finding.path && finding.body.toLowerCase().includes(cue.body.toLowerCase()) ? [i] : []);
        if (matches.length === 1) hits.add(matches[0]!);
        else falsePositives++;
    }
    const counts = { verifiedHits: hits.size, misses: verdict === 'held' ? 0 : truth.length - hits.size,
        falsePositives, holds: Number(verdict === 'held'), elapsedMs };
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) total[key] += counts[key];
    return { verdict, ...counts, ...(details ? { findings: findings.map(({ path, body }) => ({ path, body })) } : {}) };
}

export async function evaluate(plan: ReturnType<typeof prepareEvaluation>, details: boolean, host?: { models: Set<string>; infer: ReviewInference; checkout?: boolean }) {
    const production = totals();
    const reviewers = new Map([...new Set(plan.pairs.flatMap(pair => pair.slice(0, 2)))].map(route => [route, totals()]));
    const pairs = plan.pairs.map(routes => ({ models: routes.map(r => r.model), ...totals() }));
    const cases = [];
    const models = host?.models ?? plan.models;
    if (!host && plan.cases.some(item => !item.replay)) throw new Error('Offline evaluation requires replay answers for every case');
    for (const routes of plan.pairs) for (const route of routes) {
        if (!models.has(route.model)) throw new Error(`Unavailable model: ${route.model}`);
    }
    for (const { input, repository, truth, replay, production: baseline } of plan.cases) {
        const evidence = host?.checkout ? { ...input, checkout: await loadReviewCheckout(repository, input.snapshot.headSha) } : input;
        const individuals = new Map<ReviewRoute, ReturnType<typeof score> & Partial<Pick<ReviewPayloadV5, 'summary' | 'objectiveAssessment'>>>();
        const combined = [];
        for (const [index, routes] of plan.pairs.entries()) {
            const start = Date.now();
            const { result } = await assessReview(evidence, routes, 'private', plan.account, async (route, prompt, team) => {
                for (const selected of routes) checkRoute(selected, repository, models);
                if (host) return host.infer(route, prompt, team);
                const saved = (key: string) => ({ sessionId: 'offline', text: JSON.stringify(replay?.[key]) ?? '' });
                return { ...saved(`${index}:${route.model}`), children: routes.slice(0, 2).map(r => saved(r.model)) };
            });
            for (const route of routes.slice(0, 2)) {
                const session = result.sessions.find(s => s.task === 'review' && s.model === route.model);
                if (!individuals.has(route)) {
                    const report = session?.report;
                    const findings = report?.findings.filter(isApprovalBlocker) ?? [];
                    const verdict = findings.length ? 'blocking' : report?.conclusion === 'clear' ? 'clear' : 'held';
                    individuals.set(route, {
                        ...score(reviewers.get(route)!, truth, verdict, session?.elapsedMs ?? 0, findings, details),
                        ...(details && report ? { summary: report.summary, objectiveAssessment: report.objectiveAssessment } : {}),
                    });
                }
            }
            const findings = 'payload' in result ? result.payload.findings : [];
            const final = result.sessions.find(s => s.task === 'coordinate');
            const verdict = 'payload' in result ? result.payload.conclusion === 'blocking' ? 'blocking' : 'clear' : 'held';
            combined.push({ ...score(pairs[index]!, truth, verdict, Date.now() - start, findings, details),
                ...('reason' in result ? { reason: result.sessions.some(s => s.error) ? 'Failed or invalid model response' : result.reason } : {}),
                coordinator: final ? { model: final.model, elapsedMs: final.elapsedMs,
                    ...(details && final.report ? { summary: final.report.summary, findings: final.report.findings } : {}) } : null });
        }
        cases.push({ evidenceDigest: input.snapshot.evidenceDigest, verifiedBlockers: truth.length,
            production: score(production, truth, baseline.verdict, baseline.elapsedMs, baseline.findings, details),
            reviewers: Array.from(individuals, ([{ model }, result]) => ({ model, ...result })), pairs: combined });
    }
    return { mode: host ? 'subscription' : 'replay', production, reviewers: Array.from(reviewers, ([{ model }, result]) => ({ model, ...result })), pairs, cases };
}
