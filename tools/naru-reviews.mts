#!/usr/bin/env node
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { assessReview } from './naru-lib/automatic-review.mjs';
import { fetchAuthenticatedLogin } from './naru-lib/github.mjs';
import { nodeSpawner } from './naru-lib/host-process.mjs';
import { runBenchmark } from './naru-lib/review-benchmark.mjs';
import { loadReviewCheckout } from './naru-lib/review-checkout.mjs';
import { collectReviewEvidence } from './naru-lib/review-evidence.mjs';
import { selectReviewers, withReviewHost } from './naru-lib/review-inference.mjs';
import { checkConsent, reviewHome, reviewSettings } from './naru-lib/review-settings.mjs';
import { publishReview, reconcileReview } from './naru-lib/review-publish.mjs';
import { listReviews, watchReviews } from './naru-lib/review-watch.mjs';
import { isPlainObject, isPositiveInteger, safeError } from './naru-lib/validate.mjs';

const database = join(reviewHome, 'reviews.sqlite');
const usage = `Usage: naru reviews [--list] [--json]
       naru reviews --pr OWNER/REPO#N [--checkout] [--retry-held] [--json]
       naru reviews --pr OWNER/REPO#N [--checkout] --publish comments|formal
       naru reviews --once|--watch [--checkout] [--publish comments|formal]
       naru reviews --benchmark

Read local results by default. --pr checks one requested revision. Only Go
routes participate in --once and --watch (all repositories, every five minutes).
--benchmark uses subscription quota on synthetic examples and never publishes.
--retry-held reruns one held revision privately, only if no submission was attempted.
--checkout lets reviewers request source excerpts from the exact PR head, including unchanged files.
Results stay private unless you opt into GitHub submissions for this run.
Configure account, repositories and routes in ~/.naru/reviews.json (mode 600).`;

function printReviews() {
    const rows = listReviews(database);
    if (!rows.length) console.log('No local reviews yet. Run naru reviews --help for setup.');
    for (const row of rows) {
        const result = row.reviewResult ?? row.result;
        const details = isPlainObject(result) ? result : {};
        const payload = isPlainObject(details.payload) ? details.payload : {};
        const heading = `${row.owner}/${row.repo}#${row.number} ${row.headSha.slice(0, 8)}  ${row.status}`;
        const lines = [heading, details.trigger, details.reason ?? payload.summary];
        if (Array.isArray(details.skipped)) for (const reason of details.skipped) lines.push(`Skipped ${reason}`);
        const decision = Array.isArray(details.sessions) && details.sessions.find(s => s.task === 'coordinate')?.report;
        const findings = decision?.findings ?? payload.findings;
        if (Array.isArray(findings)) for (const item of findings) lines.push(`${item.priority} ${item.path}: ${item.body}`);
        if (Array.isArray(details.sessions)) for (const session of details.sessions) {
            lines.push(`${session.task}: ${session.model} (${session.elapsedMs} ms) ${session.error ?? session.report?.conclusion ?? ''}`);
        }
        console.log(lines.filter(Boolean).map(line => String(line).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')).join('\n  '));
    }
}

async function main() {
    const { values } = parseArgs({ options: {
        list: { type: 'boolean' }, once: { type: 'boolean' }, watch: { type: 'boolean' }, json: { type: 'boolean' },
        pr: { type: 'string', multiple: true }, benchmark: { type: 'boolean' }, checkout: { type: 'boolean' },
        'retry-held': { type: 'boolean' },
        publish: { type: 'string', multiple: true }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) return console.log(usage);
    if (values['retry-held'] && (!values.pr || values.publish)) throw new Error(usage);
    if (values.checkout && !values.once && !values.watch && !values.pr) throw new Error(usage);
    if ([values.list, values.once, values.watch, values.pr, values.benchmark].filter(Boolean).length > 1
        || (values.pr && values.pr.length !== 1) || (values.benchmark && values.publish)) throw new Error(usage);
    if (!values.once && !values.watch && !values.pr && !values.benchmark) {
        if (values.publish) throw new Error(usage);
        return values.json ? console.log(JSON.stringify(listReviews(database), null, 2)) : printReviews();
    }
    if (values.json && (!values.pr || values.publish)) throw new Error(usage);
    const publication = values.publish?.[0] ?? 'private';
    if ((values.publish?.length ?? 0) > 1 || (publication !== 'private' && publication !== 'comments' && publication !== 'formal')) throw new Error(usage);
    if (process.env.GH_HOST && process.env.GH_HOST !== 'github.com') throw new Error('Only github.com is supported');
    const settings = await reviewSettings();
    if (!settings) throw new Error('Create ~/.naru/reviews.json (chmod 600) before starting reviews. See docs/automatic-reviews.md.');
    const { account, repositories, reviewers } = settings;
    if (values.benchmark) {
        return withReviewHost(async (models, infer) => {
            const { selected, skipped } = selectReviewers(reviewers, models, 'benchmark');
            console.log(JSON.stringify({ skipped, ...await runBenchmark(selected, async (route, prompt, agent) => {
                await checkConsent(settings);
                return infer(route, prompt, agent);
            }) }, null, 2));
        });
    }
    const trigger = values.pr ? 'manual' : 'poll';
    const [repository, number, extra] = values.pr?.[0]?.toLowerCase().split('#') ?? [];
    if (values.pr && (!repository || !repositories.includes(repository) || extra !== undefined || !number
        || !/^[1-9]\d*$/.test(number) || !isPositiveInteger(Number(number)))) throw new Error('Use --pr OWNER/REPO#N for a configured repository');
    const spawn = nodeSpawner({ ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' });
    const review = await watchReviews({ account, database, once: !values.watch, intervalSeconds: 300, retryHeld: !!values['retry-held'],
        ...(repository ? { repositories: [repository], pullNumber: Number(number) } : { repositories }),
        review: job => withReviewHost(async (models, infer) => {
            const repo = `${job.owner}/${job.repo}`;
            const { selected, skipped } = selectReviewers(reviewers, models, trigger, repo);
            const context = { trigger, skipped, selected: selected.map(route => route.model), checkout: !!values.checkout };
            console.error(`Reviewing ${repo}#${job.number} as ${account} (${publication})`);
            for (const reason of skipped) console.error(`  Skipped ${reason}`);
            let input: Parameters<typeof assessReview>[0];
            try {
                input = await collectReviewEvidence(job, { spawn });
                if (values.checkout) {
                    await checkConsent(settings);
                    input.checkout = await loadReviewCheckout(repo, input.snapshot.headSha);
                }
            } catch (error) {
                const reason = safeError(error);
                if (/rate.limit|HTTP 429|retry-after/i.test(reason)) throw error;
                return { status: 'held', result: { ...context, reason } };
            }
            if ((await fetchAuthenticatedLogin({ spawn })).toLowerCase() !== account.toLowerCase()) throw new Error('Authenticated GitHub account changed');
            const assessment = await assessReview(input, selected, publication, account, async (route, prompt, agent) => {
                await checkConsent(settings);
                return infer(route, prompt, agent);
            }, line => console.error(`  ${line}`));
            if (assessment.status !== 'ready') {
                const outcome = 'payload' in assessment.result ? assessment.result.payload.conclusion : assessment.result.reason;
                console.error(`${assessment.status}: ${outcome.replace(/[\p{Cc}\p{Cf}]/gu, ' ')}`);
                return { status: assessment.status, result: { ...context, ...assessment.result } };
            }
            const receipt = await publishReview(assessment.result.payload, account, async marker => {
                await checkConsent(settings);
                await job.beforePost(marker);
            }, spawn);
            console.error(`GitHub review: ${receipt.status}`);
            return { status: receipt.status, result: { ...context, ...assessment.result, receipt: receipt.result } };
        }),
        reconcile: job => reconcileReview(job, account, job.marker, spawn),
    });
    if (values.json) return console.log(JSON.stringify(review));
    console.log('Check local results with naru reviews.');
}

process.umask(0o077);
main().catch(error => {
    console.error(`naru reviews: ${error instanceof SyntaxError ? 'Invalid JSON configuration' : safeError(error)}`);
    process.exitCode = 1;
});
