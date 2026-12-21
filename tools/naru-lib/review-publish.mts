import { fetchAuthenticatedLogin, type PullTarget } from './github.mjs';
import { nodeSpawner } from './host-process.mjs';
import { matchesReviewReceipt, postReview, type ReviewPayloadV5 } from './review.mjs';
import { run, type Spawn } from './transport.mjs';
import { is40HexSha, isPositiveInteger, isSafeOwner, isSafeRepo, safeError } from './validate.mjs';

type Publication = { status: 'posted' | 'held' | 'unknown'; result: unknown };

export async function publishReview(payload: ReviewPayloadV5, account: string, beforePost: (marker: string) => Promise<void>,
    spawn: Spawn = nodeSpawner({ ...process.env })): Promise<Publication> {
    let marker: string | undefined;
    const result = await postReview({ reviewResult: payload }, { agent: 'naru' }, {
        spawn, automatic: { account, beforePost: async value => {
            await beforePost(value);
            marker = value;
        } },
    });
    if (result.outcomeUnknown && marker)
        return reconcileReview({ ...payload.target, headSha: payload.snapshot.headSha }, account, marker, spawn);
    return { status: result.ok ? 'posted' : result.outcomeUnknown ? 'unknown' : 'held', result };
}

// Read the submitted commit even if the pull request has since advanced or closed.
export async function reconcileReview(target: PullTarget & { headSha: string }, account: string, marker: string,
    spawn: Spawn = nodeSpawner({ ...process.env })): Promise<Publication> {
    const { owner, repo, number, headSha } = target;
    if (!isSafeOwner(owner) || !isSafeRepo(repo) || repo === '.' || repo === '..' || !isPositiveInteger(number) || !is40HexSha(headSha)
        || !marker.toLowerCase().startsWith(`<!-- naru-review:${owner}/${repo}#${number} head=${headSha} `.toLowerCase())
        || !marker.endsWith(' -->'))
        return { status: 'unknown', result: 'Invalid review target or marker' };
    try {
        if ((await fetchAuthenticatedLogin({ spawn })).toLowerCase() !== account.toLowerCase())
            return { status: 'unknown', result: 'Authenticated GitHub account changed' };
        const endpoint = `repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`;
        const response = await run(['gh', 'api', '--method', 'GET', endpoint, '--paginate', '--slurp'], { spawn, maxBytes: 32 * 1024 * 1024 });
        if (!response.ok || response.stdoutTruncated)
            return { status: 'unknown', result: 'Could not read GitHub reviews' };
        const pages: unknown = JSON.parse(response.stdout);
        if (!Array.isArray(pages) || !pages.every(Array.isArray))
            return { status: 'unknown', result: 'Invalid GitHub reviews response' };
        const matches = pages.flat().filter(review => matchesReviewReceipt(review, account, headSha, marker));
        if (matches.length !== 1)
            return { status: 'unknown', result: 'No unique matching GitHub review' };
        return { status: 'posted', result: { recovered: true, reviewId: matches[0].id, reviewUrl: matches[0].html_url } };
    }
    catch (error) {
        return { status: 'unknown', result: safeError(error) };
    }
}
