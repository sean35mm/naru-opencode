#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { blockedReason, withReviewHost } from './naru-lib/review-inference.mjs';
import { reviewSettings } from './naru-lib/review-settings.mjs';
import { safeError } from './naru-lib/validate.mjs';

async function main() {
    const { values } = parseArgs({ options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
    if (values.help) return console.log('Usage: naru providers [--json]\nCheck OpenCode models without inference. Manage logins with opencode auth.');
    const settings = await reviewSettings();
    await withReviewHost(async models => {
        const routes = (settings?.reviewers ?? []).map(route => ({ model: route.model, repositories: route.repositories,
            unattended: route.unattended, expiresAt: route.expiresAt ?? null, blocked: blockedReason(route, models) ?? null }));
        if (values.json) return console.log(JSON.stringify({ models: [...models], routes }, null, 2));
        for (const route of routes) {
            const scope = route.unattended ? 'manual and polling' : 'manual';
            console.log(`${route.model} (${scope}, ${route.expiresAt ? 'expires ' + route.expiresAt : 'until revoked'}): ${route.blocked ?? 'available in OpenCode'}`);
        }
        if (!routes.length) {
            for (const model of models) console.log(model);
            console.log('No routes configured. See docs/automatic-reviews.md.');
        }
        console.log('Check logins with opencode auth list. The catalogue cannot confirm billing or remaining quota.');
    });
}

process.umask(0o077);
main().catch(error => { console.error(`naru providers: ${safeError(error)}`); process.exitCode = 1; });
