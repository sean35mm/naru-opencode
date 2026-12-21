import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { listReviews } from '../tools/naru-lib/review-watch.mjs';

const pull = { state: 'open', draft: false, number: 17, head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) } };
const watcher = new URL('../tools/naru-lib/review-watch.mjs', import.meta.url);

function fixture(t: TestContext) {
    const cwd = mkdtempSync(join(tmpdir(), 'naru-watch-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const database = join(cwd, 'reviews.db');
    const write = (name: string, value: unknown) => writeFileSync(join(cwd, name), JSON.stringify(value));
    const lines = (name: string) => readFileSync(join(cwd, name), 'utf8').trim().split('\n');
    write('user', { login: 'Viewer' });
    write('live', pull);
    write('pages', [[pull]]);
    writeFileSync(join(cwd, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const endpoint = args.at(-1);
fs.appendFileSync('calls', endpoint + '\\n');
if (args.slice(0,3).join(' ') !== 'api --method GET') process.exit(2);
if (endpoint === 'user') console.log(fs.readFileSync('user','utf8'));
else if (endpoint === 'repos/org/app/pulls/17') console.log(fs.readFileSync('live','utf8'));
else if (endpoint === 'repos/org/app/pulls?state=open&per_page=100' && args.includes('--paginate') && args.includes('--slurp')) {
    if (fs.existsSync('limited')) {
        fs.unlinkSync('limited');
        console.error('HTTP 429 Retry-After: 125');
        process.exit(1);
    }
    console.log(fs.readFileSync('pages','utf8'));
} else process.exit(3);
`, { mode: 0o700 });
    const run = (review = '', reconcile = '', once = true, single: boolean | 'retry' = false) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        import { appendFileSync, writeFileSync } from 'node:fs';
        import { StatementSync } from 'node:sqlite';
        import timers from 'node:timers/promises';
        import { syncBuiltinESMExports } from 'node:module';
        let queries = 0;
        for (const method of ['all','run','get']) {
            const original = StatementSync.prototype[method];
            StatementSync.prototype[method] = function(...args) { queries++; return original.apply(this, args); };
        }
        if (!${once}) {
            timers.setTimeout = async ms => { appendFileSync('waits', ms + '\\n'); if (ms === 10000) process.exit(0); };
            syncBuiltinESMExports();
        }
        const { watchReviews } = await import('${watcher.href}');
        const result = await watchReviews({ repositories: ${single ? "['Org/App'], pullNumber: 17" : "['Org/App', 'org/app']"}, account: 'viewer', database: 'reviews.db', once: ${once}, intervalSeconds: 10,
            retryHeld: ${single === 'retry'},
            review: async job => {
                appendFileSync('reviews', job.number + '\\n');
                ${review}
                return { status: 'private', result: { session: 's-' + job.number, findings: [] } };
            },
            reconcile: async job => {
                appendFileSync('recovered', JSON.stringify(job) + '\\n');
                ${reconcile}
                return { status: 'posted', result: { receipt: 42 } };
            }
        });
        console.log(result ? JSON.stringify(result) : queries);
    `], { cwd, env: { PATH: cwd }, timeout: 20000 });
    return { database, run, lines, write, records: () => listReviews(database) };
}

test('private results cannot be written through a symlink or to a shared database', t => {
    const { database, records } = fixture(t);
    records();
    symlinkSync(database, database + '.link');
    assert.throws(() => listReviews(database + '.link'), { code: 'ELOOP' });
    chmodSync(database, 0o644);
    assert.throws(records, /private file/);
});

test('base-only changes allow analysis but never replay an uncertain or confirmed submission', async t => {
    const { run, write, records } = fixture(t);
    const attempt = `await job.beforePost('marker'); return { status: 'unknown', result: 'lost' };`;
    await run(attempt);
    const updated = { ...pull, base: { sha: 'd'.repeat(40) } };
    write('pages', [[updated]]);
    write('live', updated);
    await assert.rejects(run(attempt, `return { status: 'unknown', result: 'waiting' };`), /no longer eligible/);
    await assert.rejects(run(attempt), /no longer eligible/);
    await run();
    assert.deepEqual(records().map(row => row.status), ['private', 'posted']);
});

test('manual discovery fetches one PR and shares duplicate protection with polling', async t => {
    const { run, lines, write } = fixture(t);
    const manual = async () => JSON.parse((await run('', '', true, true)).stdout);
    const first = await manual();
    assert.deepEqual(first, { owner: 'org', repo: 'app', number: 17, headSha: pull.head.sha, baseSha: pull.base.sha,
        account: 'viewer', cached: false, status: 'private', result: { session: 's-17', findings: [] } });
    assert.deepEqual(lines('calls'), ['user', 'repos/org/app/pulls/17']);
    await run();
    assert.deepEqual(lines('reviews'), ['17']);
    write('pages', [[{ ...pull, number: 18 }, { ...pull, base: { sha: 'd'.repeat(40) } }]]);
    await run();
    assert.deepEqual(await manual(), { ...first, cached: true });
    assert.deepEqual(lines('reviews'), ['17', '18', '17']);
});

test('private retries preserve interrupted holds and cannot reopen a submitted or completed revision', async t => {
    const { run, write, records } = fixture(t);
    const retry = (body = '') => run(body, '', true, 'retry');
    const hold = `return { status: 'held', result: 'timeout' };`;
    await run(hold);
    await assert.rejects(retry(`process.kill(process.pid, 'SIGKILL');`), { signal: 'SIGKILL' });
    await run();
    assert.equal(records()[0]?.result, 'timeout');
    await assert.rejects(retry(`await job.beforePost('marker');`), /no longer eligible/);
    const results = await Promise.allSettled([retry(), retry()]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(records()[0]?.status, 'private');
    await assert.rejects(retry(), /No eligible held review/);
    write('live', { ...pull, head: { sha: 'c'.repeat(40) } });
    await assert.rejects(retry(), /No eligible held review/);
    await run(`await job.beforePost('marker'); ${hold}`, '', true, true);
    await assert.rejects(retry(), /No eligible held review/);
});

test('three processes share paginated work and unchanged polls skip completed revisions', async t => {
    const { run, write, lines, records } = fixture(t);
    const pages = Array.from({ length: 5 }, (_, page) => Array.from({ length: 100 }, (_, i) =>
        ({ ...pull, number: page * 100 + i + 1, body: 'x'.repeat(1024) })));
    write('pages', [...pages, [{ ...pull, number: 501, draft: true }, { ...pull, number: 502, state: 'closed' }, pull]]);
    const started = performance.now();
    const results = await Promise.all([run(), run(), run()]);
    const repeated = await run();
    const queries = [...results, repeated].reduce((sum, result) => sum + Number(result.stdout), 0);
    t.diagnostic(`${lines('calls').length} gh invocations (28 simulated API requests), ${queries} SQLite statement executions, ${Math.round(performance.now() - started)}ms`);
    assert.equal(lines('calls').length, 8);
    assert.equal(lines('reviews').length, 500);
    assert.equal(new Set(lines('reviews')).size, 500);
    assert.equal(records().length, 500);
    assert.deepEqual(records().find(row => row.number === 17)?.result, { session: 's-17', findings: [] });
});

test('another process can review a different PR but cannot claim a force-push during submission', async t => {
    const { run, write, records, lines } = fixture(t);
    const active = run(`await job.beforePost('marker');
        const { existsSync } = await import('node:fs');
        while (!existsSync('release')) await timers.setTimeout(10);
        return { status: 'unknown', result: { session: 'original' } };`);
    try {
        for (let i = 0; i < 500 && records()[0]?.status !== 'posting'; i++) await delay(10);
        assert.equal(records()[0]?.status, 'posting');
        write('pages', [[{ ...pull, head: { sha: 'c'.repeat(40) } }, { ...pull, number: 18 }]]);
        await run();
        assert.deepEqual(lines('reviews'), ['17', '18']);
    } finally {
        write('release', true);
        await active;
    }
    await run();
    assert.deepEqual(lines('reviews'), ['17', '18', '17']);
    assert.deepEqual(records().find(row => row.status === 'posted')?.reviewResult, { session: 'original' });
});

test('a killed review can restart, but a killed submission only reconciles even after close', async t => {
    const { run, write, lines, records } = fixture(t);
    const crash = `process.kill(process.pid, 'SIGKILL');`;
    await assert.rejects(run(crash), { signal: 'SIGKILL' });
    await assert.rejects(run(`await job.beforePost('marker'); ${crash}`), { signal: 'SIGKILL' });
    assert.equal(records()[0]?.status, 'posting');
    write('pages', [[]]);
    await run('', `return { status: 'unknown', result: 'waiting' };`);
    assert.equal(records()[0]?.result, 'waiting');
    await Promise.all([run(), run()]);
    assert.equal(lines('recovered').length, 2);
    assert.deepEqual(JSON.parse(lines('recovered')[0]!), { owner: 'org', repo: 'app', number: 17,
        headSha: pull.head.sha, baseSha: pull.base.sha, marker: 'marker' });
    assert.deepEqual(records()[0]?.result, { receipt: 42 });
    write('pages', [[pull]]);
    await run();
    assert.deepEqual(lines('reviews'), ['17', '17']);
});

test('beforePost rejects stale revisions and account switches; new heads and bases are independent', async t => {
    const { run, write, records } = fixture(t);
    const post = `await job.beforePost('marker'); return { status: 'posted', result: 'receipt' };`;
    const moved = { ...pull, head: { sha: 'c'.repeat(40) } };
    write('live', moved);
    await assert.rejects(run(post), /changed before submission/);
    assert.deepEqual(records(), []);
    write('live', pull);
    await assert.rejects(run(`writeFileSync('user', JSON.stringify({login:'other'})); ${post}`), /account changed/);
    write('user', { login: 'viewer' });
    await run(post);
    write('pages', [[moved]]);
    await run();
    write('pages', [[{ ...moved, base: { sha: 'd'.repeat(40) } }]]);
    await run(`return { status: 'held', result: 'incomplete' };`);
    assert.deepEqual(records().map(row => row.status), ['held', 'private', 'posted']);
});

test('one-shot reports throttling; periodic polling honors retry-after and resumes its interval', async t => {
    const { run, write, lines } = fixture(t);
    write('limited', true);
    await assert.rejects(run(), /HTTP 429/);
    write('limited', true);
    await run('', '', false);
    assert.deepEqual(lines('waits'), ['125000', '10000']);
    assert.deepEqual(lines('reviews'), ['17']);
});
