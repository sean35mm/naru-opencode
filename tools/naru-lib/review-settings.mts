import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readPrivateJson } from './oc2-native-config.mjs';
import { parseReviewRoute, validRepository } from './review-inference.mjs';
import { assertPlainObject, isSafeOwner, validateAllowedKeys } from './validate.mjs';

export const reviewHome = join(homedir(), '.naru');

export async function reviewSettings() {
    const settings = await readPrivateJson(join(reviewHome, 'reviews.json'));
    if (!settings) return null;
    assertPlainObject(settings, 'review settings');
    validateAllowedKeys(settings, ['account', 'repositories', 'routes']);
    const { account, repositories, routes } = settings;
    if (!isSafeOwner(account) || !Array.isArray(repositories) || !repositories.length || !repositories.every(validRepository))
        throw new Error('Specify a GitHub account and repositories as owner/repo');
    if (!Array.isArray(routes) || !routes.length) throw new Error('Specify at least one qualified review route');
    const reviewers = routes.map(parseReviewRoute);
    if (new Set(reviewers.map(route => route.model)).size !== reviewers.length) throw new Error('Duplicate review model');
    return { account, repositories: repositories.map(name => name.toLowerCase()), reviewers };
}

export async function checkConsent(settings: NonNullable<Awaited<ReturnType<typeof reviewSettings>>>) {
    if (!isDeepStrictEqual(settings, await reviewSettings())) throw new Error('Review approvals changed. Restart reviews to use the new settings.');
}
