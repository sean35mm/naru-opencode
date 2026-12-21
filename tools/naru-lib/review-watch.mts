import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchAuthenticatedLogin, fetchPull, type PullTarget } from './github.mjs';
import { nodeSpawner } from './host-process.mjs';
import { InsufficientReviewers } from './review-inference.mjs';
import { is40HexSha, isPositiveInteger, isSafeOwner, isSafeRepo, stripSecrets } from './validate.mjs';

interface Revision extends PullTarget { headSha: string; baseSha: string }
export interface ReviewJob extends Revision { beforePost(marker: string): Promise<void> }
export interface ReconcileJob extends Revision { marker: string }
export interface ReviewOutcome { status: 'private' | 'posted' | 'held' | 'unknown'; result: unknown }
interface WatchOptions {
    repositories: string[];
    account: string;
    database: string;
    once: boolean;
    pullNumber?: number;
    retryHeld?: boolean;
    intervalSeconds: number;
    review(job: ReviewJob): Promise<ReviewOutcome>;
    reconcile(job: ReconcileJob): Promise<ReviewOutcome>;
}

function openDatabase(path: string) {
    if (!path || path === ':memory:') throw new Error('Review recovery requires a database file');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || (file.mode & 0o077))
            throw new Error('Review database must be a private file owned by you (chmod 600)');
    } finally { closeSync(fd); }
    const db = new DatabaseSync(path);
    try {
        db.exec(`PRAGMA busy_timeout = 5000;
            PRAGMA synchronous = FULL;
            CREATE TABLE IF NOT EXISTS reviews (
                account TEXT COLLATE NOCASE NOT NULL, owner TEXT COLLATE NOCASE NOT NULL,
                repo TEXT COLLATE NOCASE NOT NULL, number INTEGER NOT NULL,
                headSha TEXT NOT NULL, baseSha TEXT NOT NULL,
                status TEXT NOT NULL, pid INTEGER, marker TEXT, result TEXT, reviewResult TEXT,
                updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(account, owner, repo, number, headSha, baseSha)
            );
            CREATE UNIQUE INDEX IF NOT EXISTS active_review ON reviews(owner, repo, number) WHERE pid IS NOT NULL;`);
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

export function listReviews(database: string) {
    const db = openDatabase(database);
    try {
        return db.prepare(`SELECT account, owner, repo, number, headSha, baseSha, status, marker, result, reviewResult, updatedAt
            FROM reviews ORDER BY updatedAt DESC, rowid DESC`).all().map(row => ({
            account: String(row.account), owner: String(row.owner), repo: String(row.repo), number: Number(row.number),
            headSha: String(row.headSha), baseSha: String(row.baseSha), status: String(row.status),
            marker: row.marker === null ? null : String(row.marker), updatedAt: String(row.updatedAt),
            result: JSON.parse(String(row.result)) as unknown,
            ...(row.reviewResult === null ? {} : { reviewResult: JSON.parse(String(row.reviewResult)) as unknown }),
        }));
    } finally { db.close(); }
}

class StaleRevision extends Error {}

// Only rediscover unsubmitted work from the current open PRs. Never replay a possible POST.
function release(db: DatabaseSync, id: number, pid: number) {
    const deleted = db.prepare(`DELETE FROM reviews WHERE rowid = ? AND pid = ? AND status = 'reviewing'`).run(id, pid);
    if (!deleted.changes) db.prepare(`UPDATE reviews SET pid = NULL,
        status = CASE WHEN status = 'retrying' THEN 'held' ELSE 'unknown' END WHERE rowid = ? AND pid = ?`).run(id, pid);
}

// Local processes may spend hours in a callback. An elapsed lease cannot safely fence a late POST.
function releaseInterrupted(db: DatabaseSync) {
    for (const { rowid, pid } of db.prepare('SELECT rowid, pid FROM reviews WHERE pid IS NOT NULL').all()) {
        try { process.kill(Number(pid), 0); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            release(db, Number(rowid), Number(pid));
        }
    }
}

async function discover(spawn: ReturnType<typeof nodeSpawner>, owner: string, repo: string, number?: number): Promise<Revision[]> {
    if (number !== undefined) {
        const pull = await fetchPull({ owner, repo, number }, { spawn });
        const headSha = pull.head?.sha, baseSha = pull.base?.sha;
        if (pull.state !== 'open' || pull.draft !== false || !is40HexSha(headSha) || !is40HexSha(baseSha))
            throw new Error('Expected an open, non-draft PR with a complete revision');
        return [{ owner, repo, number, headSha, baseSha }];
    }
    const response = await spawn(['gh', 'api', '--method', 'GET', '--paginate', '--slurp',
        `repos/${owner}/${repo}/pulls?state=open&per_page=100`], { maxBytes: 32 * 1024 * 1024 });
    if (!response.ok) throw new Error(stripSecrets(response.stderr || 'GitHub pull request poll failed'));
    const pages: unknown = JSON.parse(response.stdout);
    if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error('Invalid GitHub pull request pages');
    const pulls = new Map<number, Revision>();
    for (const pull of pages.flat()) {
        if (pull?.state !== 'open' || pull.draft !== false) continue;
        const number = pull.number, headSha = pull.head?.sha, baseSha = pull.base?.sha;
        if (!isPositiveInteger(number) || !is40HexSha(headSha) || !is40HexSha(baseSha)) throw new Error('Invalid GitHub pull revision');
        pulls.set(number, { owner, repo, number, headSha, baseSha });
    }
    return [...pulls.values()];
}

export async function watchReviews(options: WatchOptions) {
    const { account, intervalSeconds, once, pullNumber } = options;
    if (options.retryHeld && pullNumber === undefined) throw new Error('Retry requires one pull request');
    if (pullNumber !== undefined && (!once || !isPositiveInteger(pullNumber) || options.repositories.length !== 1))
        throw new Error('Single-PR reviews require exactly one repository and one revision check');
    if (!isSafeOwner(account) || !options.repositories.length) throw new Error('Expected a GitHub account and repositories');
    if (!once && (!isPositiveInteger(intervalSeconds) || intervalSeconds > 2147483)) throw new Error('Invalid polling interval');
    const targets = [...new Set(options.repositories.map(name => name.toLowerCase()))].map(name => {
        const [owner, repo, extra] = name.split('/');
        if (!isSafeOwner(owner) || !isSafeRepo(repo) || repo === '.' || repo === '..' || extra !== undefined)
            throw new Error('Expected owner/repo');
        return { owner, repo };
    });
    const spawn = nodeSpawner({ ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' });
    async function checkAccount() {
        if ((await fetchAuthenticatedLogin({ spawn })).toLowerCase() !== account.toLowerCase())
            throw new Error('Authenticated GitHub account changed');
    }
    const db = openDatabase(options.database);
    try {
        const claim = db.prepare(`INSERT OR IGNORE INTO reviews(account, owner, repo, number, headSha, baseSha, status, pid)
            VALUES (?, ?, ?, ?, ?, ?, 'reviewing', ?) RETURNING rowid`);
        // Retain the last hold until the private retry finishes. Only 'reviewing' can transition to 'posting'.
        const retry = db.prepare(`UPDATE OR IGNORE reviews SET status = 'retrying', pid = ?
            WHERE account = ? AND owner = ? AND repo = ? AND number = ? AND headSha = ? AND baseSha = ?
            AND status = 'held' AND pid IS NULL AND marker IS NULL RETURNING rowid`);
        const recover = db.prepare(`UPDATE OR IGNORE reviews SET pid = ? WHERE rowid = ? AND status = 'unknown' AND pid IS NULL`);
        // A base change permits fresh analysis, but cannot clear a possible POST on this head.
        const posting = db.prepare(`UPDATE reviews AS current SET status = 'posting', marker = ?, updatedAt = CURRENT_TIMESTAMP
            WHERE rowid = ? AND pid = ? AND status = 'reviewing' AND NOT EXISTS (
                SELECT 1 FROM reviews AS prior WHERE prior.account = current.account AND prior.owner = current.owner
                AND prior.repo = current.repo AND prior.number = current.number AND prior.headSha = current.headSha
                AND prior.status IN ('unknown', 'posted'))`);
        const finish = db.prepare(`UPDATE reviews SET status = ?, result = ?, pid = NULL, updatedAt = CURRENT_TIMESTAMP,
            reviewResult = CASE WHEN status = 'unknown' THEN COALESCE(reviewResult, result) END WHERE rowid = ? AND pid = ?`);
        const pending = db.prepare(`SELECT rowid, number, headSha, baseSha, marker FROM reviews
            WHERE account = ? AND owner = ? AND repo = ? AND status = 'unknown' AND marker IS NOT NULL AND pid IS NULL`);

        async function execute(id: number, revision: Revision, marker?: string) {
            async function beforePost(value: string) {
                if (!value.trim()) throw new Error('Missing review marker');
                const live = await fetchPull(revision, { spawn });
                if (live.state !== 'open' || live.draft !== false || live.head?.sha !== revision.headSha || live.base?.sha !== revision.baseSha)
                    throw new StaleRevision('Pull request changed before submission');
                await checkAccount();
                if (!posting.run(value, id, process.pid).changes) throw new Error('Review is no longer eligible to post');
            }
            try {
                const outcome = marker === undefined ? await options.review({ ...revision, beforePost })
                    : await options.reconcile({ ...revision, marker });
                finish.run(outcome.status, JSON.stringify(outcome.result) ?? null, id, process.pid);
            } catch (error) {
                release(db, id, process.pid);
                if (!once && error instanceof StaleRevision) return;
                throw error;
            }
        }

        let backoff = 60;
        do {
            try {
                await checkAccount();
                releaseInterrupted(db);
                for (const { owner, repo } of targets) {
                    // A PR can close or move to another revision while a receipt is in flight.
                    for (const row of pending.all(account, owner, repo)) {
                        if (pullNumber !== undefined && row.number !== pullNumber) continue;
                        const id = Number(row.rowid);
                        if (recover.run(process.pid, id).changes) await execute(id, { owner, repo, number: Number(row.number),
                            headSha: String(row.headSha), baseSha: String(row.baseSha) }, String(row.marker));
                    }
                    for (const revision of await discover(spawn, owner, repo, pullNumber)) {
                        const key = [account, owner, repo, revision.number, revision.headSha, revision.baseSha];
                        const row = options.retryHeld ? retry.get(process.pid, ...key) : claim.get(...key, process.pid);
                        if (options.retryHeld && !row) throw new Error('No eligible held review for this revision');
                        try { if (row) await execute(Number(row.rowid), revision); }
                        catch (error) {
                            if (pullNumber !== undefined || !(error instanceof InsufficientReviewers)) throw error;
                            console.error(`Deferred ${owner}/${repo}: ${error.message}`);
                            if (once) process.exitCode = 1;
                            break;
                        }
                        if (pullNumber !== undefined) {
                            // A concurrent process may own a different revision. Never substitute its report.
                            const saved = db.prepare(`SELECT status, COALESCE(reviewResult, result) AS result FROM reviews
                                WHERE account = ? AND owner = ? AND repo = ? AND number = ? AND headSha = ? AND baseSha = ?`).get(...key);
                            return { account, ...revision, cached: !row && !!saved?.result,
                                status: saved?.status ?? 'busy', result: saved?.result ? JSON.parse(String(saved.result)) as unknown : null };
                        }
                    }
                }
                backoff = 60;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (once || !/rate.limit|HTTP 429|retry-after/i.test(message)) throw error;
                const retry = Number(/retry-after:\s*(\d+)/i.exec(message)?.[1] ?? 0);
                const reset = Number(/x-ratelimit-reset:\s*(\d+)/i.exec(message)?.[1] ?? 0);
                const seconds = Math.max(intervalSeconds, backoff, retry, reset - Math.floor(Date.now() / 1000));
                if (seconds > 2147483) throw error;
                console.error(`GitHub rate limit reached. Retrying in ${seconds}s.`);
                await delay(seconds * 1000);
                backoff = Math.min(3600, backoff * 2);
                continue;
            }
            if (!once) await delay(intervalSeconds * 1000);
        } while (!once);
    } finally { db.close(); }
}
