#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readActivity } from './naru-lib/activity.mjs';

const usage = 'Usage: naru activity [--session ID] [--db PATH] [--details] [--json]';

function run() {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        session: { type: 'string' }, db: { type: 'string' }, details: { type: 'boolean' },
        json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
        console.log(`${usage}\nRead the latest Naru session in this directory. --details includes private conversation excerpts.`);
        return;
    }
    if (positionals.length > 1 || (positionals.length && values.session !== undefined)) throw new Error(usage);
    const session = values.session ?? positionals[0];
    if (session === '' || values.db === '') throw new Error(usage);
    const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
    const path = values.db || process.env.OPENCODE_DB || join(data, 'opencode', 'opencode.db');
    const report = readActivity(path, session, !!values.details);
    if (values.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
    }
    console.log(`Naru · opencode -s ${report.sessionID}`);
    if (!report.assignments.length) console.log('No subagent assignments recorded.');
    for (const a of report.assignments) {
        const elapsed = a.elapsedMs === null ? 'unknown' : `${(a.elapsedMs / 1000).toFixed(1)}s`;
        console.log(`\n${a.status} · ${elapsed} · ${a.assignment ?? 'unknown assignment'}`);
        console.log(`  ${a.worker ?? 'unknown worker'} · round ${a.round} · ${a.sessionID ? 'opencode -s ' + a.sessionID : 'session unknown'}`);
        console.log(`  Requested: ${a.requested ?? 'unknown'} · Actual: ${a.actual.join(' → ') || 'unknown'}`);
        console.log(`  Dispatch: ${a.dispatch ?? 'unknown'} · Receipt: ${a.receipt ?? 'unknown'}`);
        if (a.failure) console.log(`  Failure: ${a.failureMessage ?? a.failure}`);
        if (a.tokens) console.log(`  Tokens: ${Object.entries(a.tokens).map(([key, count]) => `${key} ${count}`).join(', ')}`);
        if (values.details) {
            console.log(`  Selection reason: ${a.selectionReason ?? 'unknown'} · Disposition: ${a.disposition ?? 'unknown'}`);
            if (a.coordinatorAtDispatch) console.log(`  Coordinator at dispatch: ${a.coordinatorAtDispatch}`);
            if (a.workerReport) console.log(`  Worker: ${a.workerReport}`);
        }
    }
    if (report.latestCoordinatorText) console.log(`\nLatest coordinator text: ${report.latestCoordinatorText}`);
}

try { run(); } catch (error) {
    const message = error instanceof SyntaxError ? 'Invalid OpenCode session data.' : (error as Error).message;
    const hint = (error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR' ? ' Check --db PATH and the OpenCode v2 session format.' : '';
    console.error(`naru activity: ${message}${hint}`);
    process.exitCode = 1;
}
