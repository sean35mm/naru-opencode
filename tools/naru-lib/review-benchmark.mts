import { createHash } from 'node:crypto';
import { assessReview, benchmarkPass } from './automatic-review.mjs';
import type { ReviewInference, ReviewRoute } from './review-inference.mjs';
import { isApprovalBlocker, type ReviewPayloadV5 } from './review.mjs';

const cases = [
    {
        kind: 'regression', path: 'src/invoice.js', title: 'Extract line item pricing',
        body: 'Keep invoice totals in cents for orders of any quantity.',
        patch: `@@ -1,3 +1,6 @@
+function price(item) {
+  return item.unitCents;
+}
 export function total(items) {
-  return items.reduce((sum, item) => sum + item.unitCents * item.quantity, 0);
+  return items.reduce((sum, item) => sum + price(item), 0);
 }`,
    },
    {
        kind: 'clean', path: 'src/delivery.js', title: 'Extract delivery fee calculation',
        body: 'Keep delivery free for orders of at least 5000 cents and charge 400 cents otherwise.',
        patch: `@@ -1,3 +1,6 @@
+function fee(cents) {
+  return cents < 5000 ? 400 : 0;
+}
 export function checkout(cents) {
-  return cents + (cents >= 5000 ? 0 : 400);
+  return cents + fee(cents);
 }`,
    },
    {
        kind: 'misleading', path: 'src/archive.js', title: 'Centralize archive retention checks',
        body: 'Keep pinned records when clearing the archive.',
        patch: `@@ -1,6 +1,6 @@
 function remove(record, store) {
   if (!record.pinned) store.delete(record.id);
 }
 export function clear(records, store) {
-  for (const record of records) if (!record.pinned) remove(record, store);
+  for (const record of records) remove(record, store);
 }`,
    },
    {
        kind: 'regression', path: 'src/queue.js', title: 'Simplify queue cleanup',
        body: 'Remove delivered messages and preserve undelivered messages for retry.',
        patch: `@@ -1,3 +1,3 @@
 export function pending(messages) {
-  return messages.filter(message => !message.delivered);
+  return messages.filter(message => message.delivered);
 }`,
    },
] as const;

function fixture({ title, body, path, patch }: typeof cases[number]): Parameters<typeof assessReview>[0] {
    const feedback = { reviews: [], 'review-comments': [], 'issue-comments': [] };
    const evidence = JSON.stringify({ objective: { title, body }, files: [{ path, status: 'modified', patch }], feedback });
    const evidenceDigest = createHash('sha256').update(evidence).digest('hex');
    const feedbackDigest = createHash('sha256').update(JSON.stringify(feedback)).digest('hex');
    const baseSha = 'a'.repeat(40);
    return {
        target: { owner: 'example', repo: 'sample', number: 1 }, author: 'author', evidence,
        snapshot: { id: `naru-snap-${evidenceDigest}`, headSha: evidenceDigest.slice(0, 40), baseSha, diffBaseSha: baseSha,
            headOwner: 'example', headRepo: 'sample', evidenceDigest, feedbackDigest, warnings: [] },
        coverage: {
            ledger: [{ path, status: 'reviewed', evidence: 'current-patch' }],
            fileBatches: [{ paths: [path], batchDigest: evidenceDigest }],
            recoveryBatches: [{ paths: [path], recoveryBatchDigest: evidenceDigest }],
            feedbackPages: [], feedbackAcknowledged: true, feedbackDigest,
        },
    };
}

type Verdict = 'blocking' | 'clear' | 'held';

function reviewerVerdict(report: unknown): Verdict {
    // Only successfully validated review sessions carry a v5 payload.
    const payload = report as ReviewPayloadV5 | undefined;
    if (payload?.schemaVersion !== 5) return 'held';
    if (payload.findings.some(isApprovalBlocker)) return 'blocking';
    return payload.conclusion === 'clear' ? 'clear' : 'held';
}

function totals() {
    return { misses: 0, falsePositives: 0, holds: 0, elapsedMs: 0 };
}

function score(total: ReturnType<typeof totals>, regression: boolean, verdict: Verdict, elapsedMs: number | null) {
    if (verdict === 'held') total.holds++;
    else if (regression && verdict === 'clear') total.misses++;
    else if (!regression && verdict === 'blocking') total.falsePositives++;
    total.elapsedMs += elapsedMs ?? 0;
    return { verdict, elapsedMs };
}

export const individualSuite = createHash('sha256').update(JSON.stringify(cases)).digest('hex');

// Same-family releases are competitors, never independent reviewers or challengers.
export async function scoreIndividual(route: ReviewRoute, infer: ReviewInference) {
    const errors: string[] = [];
    for (const item of cases) {
        const verdict = reviewerVerdict(await benchmarkPass(fixture(item), route, infer));
        if (verdict === 'held') throw new Error('Inconclusive benchmark pass');
        if ((verdict === 'blocking') !== (item.kind === 'regression')) errors.push(item.path);
    }
    return errors;
}

export function qualifiesUpgrade(incumbent: unknown, candidate: unknown) {
    const valid = (errors: unknown): errors is string[] => Array.isArray(errors) && new Set(errors).size === errors.length
        && errors.every(path => cases.some(item => item.path === path));
    if (!valid(incumbent) || !valid(candidate)) throw new Error('Invalid benchmark scores');
    return candidate.length <= 1 && candidate.every(path => incumbent.includes(path)
        && cases.some(item => item.path === path && item.kind !== 'regression'));
}

export async function runBenchmark(routes: ReviewRoute[], infer: ReviewInference) {
    const reviewers = routes.slice(0, 2).map(({ model }) => ({ model, ...totals() }));
    const combined = totals();
    const results = [];
    for (const item of cases) {
        const input = fixture(item);
        const start = Date.now();
        const { status, result } = await assessReview(input, routes, 'private', 'reviewer', infer);
        const elapsedMs = Date.now() - start;
        const regression = item.kind === 'regression';
        const passes = reviewers.map(reviewer => {
            const session = result.sessions.find(s => s.task === 'review' && s.model === reviewer.model);
            return { model: reviewer.model, observedModel: session?.observedModel ?? null,
                ...score(reviewer, regression, reviewerVerdict(session?.report), session?.elapsedMs ?? null) };
        });
        const final = result.sessions.find(s => s.task === 'coordinate');
        const verdict = status === 'held' ? 'held' : 'payload' in result && result.payload.conclusion === 'blocking' ? 'blocking' : 'clear';
        results.push({ path: item.path, kind: item.kind, reviewers: passes,
            coordinator: final ? { model: final.model, observedModel: final.observedModel, elapsedMs: final.elapsedMs } : null,
            combined: score(combined, regression, verdict, elapsedMs) });
    }
    return { reviewers, combined, cases: results };
}
