#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readPrivateJson } from './naru-lib/oc2-native-config.mjs';
import { evaluate, prepareEvaluation } from './naru-lib/review-evaluation.mjs';
import { withReviewHost } from './naru-lib/review-inference.mjs';
import { checkConsent, reviewSettings } from './naru-lib/review-settings.mjs';
import { safeError } from './naru-lib/validate.mjs';

const usage = `Usage: naru evaluate FILE [--use-subscriptions [--checkout]] [--details]
Replay private frozen PRs offline by default. --use-subscriptions sends the
approved patches and objective to the configured models and consumes quota.
--checkout also fetches each head and lets models inspect unchanged source.
--details includes private review text. Never posts. See docs/evaluation.md.`;

async function main() {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        'use-subscriptions': { type: 'boolean' }, checkout: { type: 'boolean' }, details: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) return console.log(usage);
    if (positionals.length !== 1 || (values['use-subscriptions'] && process.env.CI) || (values.checkout && !values['use-subscriptions'])) throw new Error(usage);
    const settings = await reviewSettings();
    if (!settings) throw new Error('Configure ~/.naru/reviews.json first');
    const plan = prepareEvaluation(await readPrivateJson(positionals[0]!), settings);
    const details = values.details ?? false;
    const report = values['use-subscriptions']
        ? await withReviewHost((models, infer) => evaluate(plan, details, { models, checkout: !!values.checkout, infer: async (route, prompt, agent) => {
            await checkConsent(settings);
            return infer(route, prompt, agent);
        } }))
        : await evaluate(plan, details);
    console.log(JSON.stringify(report, null, 2));
}

main().catch(error => { console.error(safeError(error)); process.exitCode = 1; });
