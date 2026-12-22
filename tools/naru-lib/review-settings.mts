import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readPrivateJson, updatePrivateJson } from './oc2-native-config.mjs';
import { parseReviewRoute, validRepository } from './review-inference.mjs';
import { assertPlainObject, isSafeOwner, validateAllowedKeys } from './validate.mjs';

export const reviewHome = join(homedir(), '.naru');
const settingsPath = join(reviewHome, 'reviews.json');

export async function reviewSettings() {
    const settings = await readPrivateJson(settingsPath);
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

export async function replaceReviewModels(replace: (models: string[]) => string[]) {
    await updatePrivateJson(settingsPath, raw => {
        const settings = raw as { routes: Array<{ model: string }> };
        const models = replace(settings.routes.map(route => route.model));
        return { ...settings, routes: settings.routes.map((route, i) => ({ ...route, model: models[i] })) };
    });
}

export async function checkConsent(settings: NonNullable<Awaited<ReturnType<typeof reviewSettings>>>) {
    if (!isDeepStrictEqual(settings, await reviewSettings())) throw new Error('Review approvals changed. Restart reviews to use the new settings.');
}
