import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { readActivity } from '../tools/naru-lib/activity.mjs';

test('native activity separates inline results, background receipts and continued rounds', t => {
    const root = mkdtempSync(join(tmpdir(), 'naru-activity-'));
    const path = join(root, 'opencode.db');
    const db = new DatabaseSync(path);
    t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
    db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE session_v2(id TEXT PRIMARY KEY,parent_id TEXT,agent TEXT,directory TEXT,time_updated INTEGER,time_archived INTEGER);
        CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
        INSERT INTO session_v2 VALUES ('ses_parent',NULL,'naru','.',1,NULL),('ses_child','ses_parent','writer','.',2,NULL),
            ('ses_other',NULL,'naru','elsewhere',3,NULL),('ses_private','ses_other','writer','elsewhere',4,NULL);`);
    db.prepare('UPDATE session_v2 SET directory=? WHERE id=?').run(process.cwd(), 'ses_parent');
    const message = (session: string, time: number, type: string, data: unknown) =>
        db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(`msg_${time}`, session, type, time, time, JSON.stringify(data));
    const call = (ran: number, status: string, child = 'ses_child') => ({
        type: 'tool', name: 'subagent', id: `call_${ran}`, time: { ran, completed: ran + 1 },
        state: { status: 'completed', input: { agent: 'writer', description: 'Check replay', prompt: 'private brief', model: 'fixture/a#medium' },
            metadata: { sessionID: child, status } },
    });
    message('ses_parent', 1, 'assistant', { content: [call(2, 'completed')] });
    message('ses_child', 3, 'assistant', { model: { providerID: 'fixture', id: 'b', variant: 'high' }, tokens: { input: 11, output: 3 },
        content: [{ type: 'text', text: 'One record' }, { type: 'reasoning', text: 'hidden' }] });
    message('ses_child', 8, 'idle', { outcome: 'succeeded' });
    const first = readActivity(path, undefined, true).assignments[0]!;
    assert.equal(first.status, 'completed');
    assert.equal(first.requested, 'fixture/a#medium');
    assert.deepEqual(first.actual, ['fixture/b#high']);
    assert.equal(first.workerReport, 'One record');
    assert.equal(first.elapsedMs, 6);
    assert.deepEqual(first.tokens, { input: 11, output: 3 });

    db.exec('CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,data TEXT,PRIMARY KEY(message_id,ordinal))');
    message('ses_parent', 9, 'assistant', { content: [] });
    for (const [i, child] of ['ses_child', 'ses_private', 'ses_missing'].entries()) {
        db.prepare("INSERT INTO session_part VALUES ('msg_9','ses_parent',?,'tool',?)").run(i, JSON.stringify(call(10, 'running', child)));
    }
    message('ses_private', 12, 'assistant', { model: { providerID: 'other', id: 'private' } });
    message('ses_parent', 13, 'synthetic', { metadata: { source: 'subagent', childID: 'ses_child', state: 'completed' } });
    message('ses_parent', 14, 'synthetic', { metadata: { source: 'subagent', childID: 'ses_missing', state: 'completed' } });
    db.exec('BEGIN IMMEDIATE');
    message('ses_child', 15, 'idle', { outcome: 'failed' });
    const output = execFileSync(process.execPath, [join(import.meta.dirname, '../tools/naru-activity.mjs'), '--db', path, '--json'], { encoding: 'utf8' });
    assert.doesNotMatch(output, /private brief|hidden|One record|other\/private/);
    const rows = JSON.parse(output).assignments;
    assert.deepEqual(rows.map((row: { status: string }) => row.status), ['completed', 'pending', 'pending', 'completed']);
    assert.equal(rows[1].round, 2);
    assert.equal(rows[1].dispatch, 'completed');
    assert.deepEqual(rows[1].actual, []);
    assert.equal(rows[1].tokens, null);
    db.exec('COMMIT');
    const final = readActivity(path, 'ses_parent', true).assignments;
    assert.deepEqual(final[0], first);
    assert.equal(final[1]?.status, 'failed');
    assert.throws(() => readActivity(path, 'ses_child', false), /No such Naru/);
});
