import { DatabaseSync } from 'node:sqlite';
import { isPlainObject, type UnknownRecord } from './validate.mjs';

function record(value: unknown): UnknownRecord {
    return isPlainObject(value) ? value : {};
}

function label(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    return value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 300) || null;
}

function sessionID(value: unknown): string | null {
    return typeof value === 'string' && /^ses[a-zA-Z0-9_-]+$/.test(value) ? value : null;
}

function model(value: unknown): string | null {
    if (typeof value === 'string') return label(value);
    const { providerID, id, model, variant } = record(value);
    if (!label(providerID) || !label(id ?? model)) return null;
    return `${label(providerID)}/${label(id ?? model)}${label(variant) ? '#' + label(variant) : ''}`;
}

interface Message {
    type: string;
    created: number;
    data: UnknownRecord;
    parts: UnknownRecord[];
}

function excerpt(message: Message): string | null {
    return label(message.parts.filter(part => part.type === 'text').map(part => label(part.text)).join(' '));
}

// OC 2.0 stores assistant content inline. 2.5 moves it to session_part.
function messages(db: DatabaseSync, parent: string, details: boolean) {
    const split = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_part'").get();
    const rows = db.prepare(`
        SELECT m.session_id, m.type, m.time_created, m.data,
            ${split ? `(SELECT json_group_array(p.data ORDER BY p.ordinal) FROM session_part p
                WHERE p.message_id=m.id AND p.session_id=m.session_id
                  AND ((m.session_id=$parent AND p.type='tool') ${details ? "OR p.type='text'" : ''}))` : 'NULL'} AS parts
        FROM session_message m
        WHERE m.session_id IN (SELECT $parent UNION ALL SELECT id FROM session_v2 WHERE parent_id=$parent)
          AND m.type IN ('assistant','idle','synthetic','error')
        ORDER BY m.session_id, m.seq`).iterate({ $parent: parent });
    const grouped = new Map<string, Message[]>();
    for (const row of rows) {
        const id = String(row.session_id);
        const data = record(JSON.parse(String(row.data)));
        const parts: UnknownRecord[] = row.parts ? JSON.parse(String(row.parts)).map((raw: string) => record(JSON.parse(raw))) : [];
        if (!parts.length && Array.isArray(data.content)) parts.push(...data.content.filter(isPlainObject));
        delete data.content;
        const list = grouped.get(id) ?? [];
        list.push({ type: String(row.type), created: Number(row.time_created), data,
            parts: parts.filter(p => (details && p.type === 'text') || (id === parent && p.type === 'tool' && p.name === 'subagent')) });
        grouped.set(id, list);
    }
    return grouped;
}

function usage(messages: Message[]) {
    const totals: Record<string, number> = {};
    for (const { data } of messages) {
        const { input, output, reasoning, cache } = record(data.tokens);
        for (const [key, value] of Object.entries({ input, output, reasoning, cacheRead: record(cache).read, cacheWrite: record(cache).write })) {
            if (typeof value === 'number' && value >= 0) totals[key] = (totals[key] ?? 0) + value;
        }
    }
    return Object.keys(totals).length ? totals : null;
}

function assignments(parent: Message[], grouped: Map<string, Message[]>, details: boolean) {
    const calls = parent.flatMap(message => message.type !== 'assistant' ? [] : message.parts
        .filter(part => part.type === 'tool')
        .map(part => {
            const state = record(part.state), time = record(part.time);
            const input = record(state.input), metadata = record(state.metadata);
            const child = sessionID(metadata.sessionID) ?? sessionID(input.sessionID);
            const start = time.ran ?? time.created;
            return { message, part, state, input, metadata, child, start: typeof start === 'number' ? start : message.created };
        }));
    const notices = new Map<string, Message>();
    for (const entry of parent) {
        const meta = record(entry.data.metadata), id = sessionID(meta.childID);
        if (entry.type === 'synthetic' && meta.source === 'subagent' && id && !notices.has(id)) notices.set(id, entry);
    }
    const starts = new Map<string, number[]>();
    for (const { child, start } of calls) {
        if (!child) continue;
        if (!starts.has(child)) starts.set(child, []);
        starts.get(child)!.push(start);
    }
    const rounds = new Map<string, number>();
    const now = Date.now();
    return calls.map(({ message, part, state, input, metadata, child, start }) => {
        const round = child ? (rounds.get(child) ?? 0) + 1 : 1;
        if (child) rounds.set(child, round);
        // A follow-up may join an existing run. Never count later work twice
        // or attribute the next round's idle to an unobserved earlier outcome.
        const next = child ? starts.get(child)?.[round] : undefined;
        const receipt = label(metadata.status);
        const dispatch = label(state.status);
        const rejected = dispatch === 'error' || dispatch === 'failed';
        const history = child && !rejected ? grouped.get(child) ?? [] : [];
        const work: Message[] = [];
        let idle: Message | undefined;
        for (const entry of history) {
            if (entry.created < start) continue;
            if (next !== undefined && entry.created >= next) break;
            if (entry.type === 'idle') { idle = entry; break; }
            work.push(entry);
        }
        const error = work.find(entry => entry.type === 'error' || entry.data.error);
        // A late notification has no round ID. Never reuse one on a continuation.
        const first = child && round === 1 && !rejected ? notices.get(child) : undefined;
        const notice = first && first.created >= start && (next === undefined || first.created < next) ? first : undefined;
        const outcome = rejected ? 'dispatch failed' : label(idle?.data.outcome) ?? (error ? 'failed' : null)
            ?? label(record(notice?.data.metadata).state) ?? receipt;
        const status = outcome === 'succeeded' ? 'completed' : outcome === 'running' || (!outcome && dispatch === 'running')
            ? next === undefined ? 'pending' : 'unknown' : outcome ?? 'unknown';
        const end = idle?.created ?? error?.created ?? notice?.created ?? record(part.time).completed;
        const elapsed = status === 'pending' ? now : status === 'unknown' ? null : end;
        const replies = work.filter(entry => entry.type === 'assistant');
        const actual = [...new Set(replies.map(entry => model(entry.data.model)).filter(value => value !== null))];
        const requested = model(input.model);
        const failure = state.error ?? error?.data.error ?? error?.data;
        return {
            callID: label(part.id), sessionID: child, round, assignment: label(input.description), worker: label(input.agent),
            requested, actual, dispatch, receipt, status, elapsedMs: typeof elapsed === 'number' ? Math.max(0, elapsed - start) : null,
            failure: label(record(failure).type) ?? label(record(failure).name) ?? (failure ? 'error' : null), tokens: usage(replies),
            selectionReason: label(input.reason), disposition: label(metadata.disposition),
            ...(details ? { coordinatorAtDispatch: excerpt(message), workerReport: replies.map(excerpt).filter(Boolean).at(-1) ?? null,
                failureMessage: label(record(failure).message) ?? label(failure) } : {}),
        };
    });
}

export function readActivity(path: string, session: string | undefined, details: boolean) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
        db.exec('BEGIN');
        const parent = db.prepare(`SELECT id FROM session_v2 WHERE parent_id IS NULL AND agent='naru'
            AND ${session ? 'id=?' : 'directory=? AND time_archived IS NULL'} ORDER BY time_updated DESC, id LIMIT 1`)
            .get(session ?? process.cwd());
        if (!parent) throw new Error(session ? 'No such Naru coordinator session.' : 'No Naru coordinator in this directory. Specify --session ID.');
        const id = sessionID(parent.id);
        if (!id) throw new Error('Invalid OpenCode session ID');
        const grouped = messages(db, id, details);
        const coordinator = grouped.get(id) ?? [];
        grouped.delete(id);
        return {
            sessionID: id, assignments: assignments(coordinator, grouped, details),
            ...(details ? { latestCoordinatorText: coordinator.filter(m => m.type === 'assistant').map(excerpt).filter(Boolean).at(-1) ?? null } : {}),
        };
    } finally { db.close(); }
}
