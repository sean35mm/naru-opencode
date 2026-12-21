import { createHash } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fetchHostAgents, fetchHostCatalogue, startHostServer, type HostCatalogue } from './host-process.mjs';
import { nativeModelProfile, nativeModels, verifyNativeHostVersion } from './native-install.mjs';
import { readPrivateJson, type Oc2NativeModelProfile } from './oc2-native-config.mjs';
import { checkInventory, projectOc2NativeAgents } from './oc2-native-projection.mjs';
import { individualSuite, qualifiesUpgrade, scoreIndividual } from './review-benchmark.mjs';
import { withReviewHost } from './review-inference.mjs';

interface Selection { reference: string; track: boolean; previous?: string }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

const families = [
    /^openai\/gpt-M\.N-astra#(medium|high)$/,
    /^openai\/gpt-M\.N-sol#(low|medium|high|xhigh|max)$/,
    /^(xai|opencode-go)\/grok-M\.N#(low|medium|high|xhigh|max)$/,
    /^opencode-go\/(deepseek-v|glm-)M\.N-flash#(low|medium|high|xhigh|max)$/,
    /^claude-agent\/(claude-)?(opus|sonnet|haiku|fable)-M[.-]N#(low|medium|high|xhigh|max)$/,
];

// Keep the entire route except the version as the comparison key, including effort.
function release(reference: string) {
    const match = /([1-9]\d{0,3})([.-])(0|[1-9]\d{0,3})/.exec(reference);
    if (!match) return null;
    const key = reference.replace(match[0], `M${match[2]}N`);
    if (!families.some(pattern => pattern.test(key))) return null;
    return { provider: reference.split('/')[0]!, key, version: Number(match[1]) * 10000 + Number(match[3]) };
}

export function selections(profile: Oc2NativeModelProfile): Selection[] {
    const value = profile.preferences.modelUpdates;
    if (value === undefined) return [];
    const seen = new Set<string>();
    if (!Array.isArray(value)) throw new Error('Invalid model update preferences');
    for (const item of value) {
        if (!record(item) || typeof item.reference !== 'string' || !profile.models.includes(item.reference) || seen.has(item.reference)
            || !release(item.reference) || typeof item.track !== 'boolean') throw new Error('Invalid model update selection');
        seen.add(item.reference);
        if (item.previous !== undefined) {
            const old = typeof item.previous === 'string' && release(item.previous), current = release(item.reference)!;
            if (!old || old.key !== current.key || old.version >= current.version || !item.track) throw new Error('Invalid model rollback selection');
        }
    }
    return value;
}

async function qualifiedRoutes(root: string) {
    const path = join(root, 'naru-subscription-routes.json');
    const value = await readPrivateJson(path);
    if (!record(value) || value.schemaVersion !== 1 || value.directory !== process.cwd() || value.billing !== 'subscription-only'
        || value.meteredFallback !== false || value.retries !== 'subscription-only' || value.auxiliary !== 'subscription-only'
        || value.dataPolicy !== 'same-approved-policy'
        || (value.durable === true ? value.expiresAt !== undefined : value.durable !== undefined || typeof value.expiresAt !== 'string'
            || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value.expiresAt) || !(Date.parse(value.expiresAt) > Date.now()))
        || !Array.isArray(value.references) || !value.references.every(ref => typeof ref === 'string'
            && (release(ref) || /^openai\/gpt-[1-9]\d{0,3}\.\*-astra#(medium|high)$/.test(ref)))) {
        throw new Error(`Paused: missing, expired or invalid subscription-only qualification for this directory in ${path}. See docs/model-updates.md.`);
    }
    const packages = value.providerPackages ?? { openai: value.providerPackage };
    if (!record(packages) || (value.providerPackages !== undefined && value.providerPackage !== undefined)
        || !Object.values(packages).every(pkg => typeof pkg === 'string' && pkg.trim())) throw new Error('Paused: invalid provider package policy');
    const benchmarks = value.privateBenchmarkPassed === undefined ? [] : value.privateBenchmarkPassed;
    if (!Array.isArray(benchmarks) || !benchmarks.every(ref => typeof ref === 'string' && release(ref))) throw new Error('Paused: invalid private benchmark qualification');
    const automatic = value.automaticBenchmarkProviders === undefined ? [] : value.automaticBenchmarkProviders;
    if (!Array.isArray(automatic) || !automatic.every(id => typeof id === 'string' && Object.hasOwn(packages, id)
        && ['openai', 'claude-agent', 'opencode-go', 'xai'].includes(id))) throw new Error('Paused: invalid automatic benchmark providers');
    return { packages, approved: new Set<string>(value.references), passed: new Set<string>(benchmarks), automatic: new Set<string>(automatic),
        ...(typeof value.expiresAt === 'string' ? { expiresAt: value.expiresAt } : {}) };
}

type Policy = Awaited<ReturnType<typeof qualifiedRoutes>>;

function resolveSelections(current: Selection[], catalogue: HostCatalogue, { packages, approved, passed, automatic }: Policy, notes: string[], pool: string[]) {
    const available = new Map<string, NonNullable<ReturnType<typeof release>>>();
    for (const entry of catalogue.entries ?? []) {
        if (!entry.stable || entry.eligibility !== 'eligible' || entry.id !== entry.upstreamModelID) continue;
        for (const variant of entry.variantIDs) {
            const ref = `${entry.reference}#${variant}`;
            const version = release(ref);
            if (version) available.set(ref, version);
        }
    }
    const qualified = (ref: string) => approved.has(ref) || approved.has(ref.replace(/\.\d+-astra#/, '.*-astra#'));
    return current.map(item => {
        const { reference, track } = item;
        if (!qualified(reference)) throw new Error(`Paused: ${reference} lacks subscription-only qualification`);
        const original = release(reference)!;
        const pkg = packages[original.provider];
        if (!pkg || catalogue.providers.find(provider => provider.id === original.provider)?.package !== pkg) throw new Error(`Paused: ${original.provider} provider package does not match the trusted route`);
        if (!available.has(reference)) {
            if (automatic.has(original.provider) && item.previous && qualified(item.previous) && available.has(item.previous)) {
                return { reference: item.previous, track: false };
            }
            throw new Error(`Paused: catalogue cannot confirm stable tool support and effort for ${reference}`);
        }
        if (!track) return item;
        let best = reference;
        for (const [candidate, next] of available) {
            if (next.key !== original.key || next.version <= original.version || pool.includes(candidate)) continue;
            if (!qualified(candidate)) notes.push(`Skipped ${candidate}: no subscription-only qualification.`);
            else if (!passed.has(candidate) && !automatic.has(original.provider)) notes.push(`Skipped ${candidate}: no private benchmark qualification.`);
            else if (next.version > available.get(best)!.version) best = candidate;
        }
        return best === reference ? item : { reference: best, track, previous: reference };
    });
}

async function qualifyUpgrades(root: string, executable: string, profile: Oc2NativeModelProfile, routes: Policy,
    current: Selection[], next: Selection[], apply: boolean, notes: string[]) {
    let attempted = false;
    for (const [i, { reference: candidate, track }] of next.entries()) {
        const incumbent = current[i]!.reference;
        if (!track || incumbent === candidate || routes.passed.has(candidate)) continue;
        const provider = release(candidate)!.provider, pkg = routes.packages[provider] as string;
        const key = { directory: process.cwd(), package: pkg, incumbent, candidate, suite: individualSuite };
        const digest = createHash('sha256').update(JSON.stringify(key)).digest('hex');
        const path = join(root, `naru-benchmark-${digest}.json`);
        let result = await readPrivateJson(path);
        if (result === null && apply && !attempted) {
            attempted = true;
            // Claim before the first prompt. An interrupted run must never silently rebill.
            await writeFile(path, JSON.stringify({ key, pending: true }), { mode: 0o600, flag: 'wx', flush: true });
            try {
                result = await withReviewHost(async (models, infer) => {
                    if (!models.has(incumbent) || !models.has(candidate)) throw new Error('Unavailable benchmark route');
                    let remaining = 8;
                    const score = (model: string) => scoreIndividual({ model, subscriptionOnly: true, repositories: [],
                        ...(routes.expiresAt ? { expiresAt: routes.expiresAt } : {}) }, async (route, prompt) => {
                        if (remaining-- <= 0) throw new Error('Automatic benchmark prompt budget exhausted');
                        if (!isDeepStrictEqual(routes, await qualifiedRoutes(root)) || !isDeepStrictEqual(profile, await nativeModelProfile(root))) {
                            throw new Error('Model preferences or consent changed');
                        }
                        return infer(route, prompt);
                    });
                    return { key, baseline: await score(incumbent), challenger: await score(candidate) };
                }, { executable, provider, package: pkg });
            } catch {
                result = { key, failed: true };
            }
            const temporary = `${path}.${process.pid}`;
            await writeFile(temporary, JSON.stringify(result), { mode: 0o600, flag: 'wx', flush: true });
            await rename(temporary, path);
        }
        if (result === null) notes.push(`Deferred ${candidate}: would benchmark against ${incumbent} on a refresh.`);
        else {
            if (!record(result) || !isDeepStrictEqual(result.key, key)) throw new Error(`Invalid benchmark record: ${path}`);
            if (result.pending || result.failed) notes.push(`Skipped ${candidate}: incomplete benchmark; check ${path} before retrying.`);
            else if (qualifiesUpgrade(result.baseline, result.challenger)) continue;
            else notes.push(`Skipped ${candidate}: did not pass against ${incumbent}.`);
        }
        next[i] = current[i]!;
    }
}


export async function manageModels(root: string, executable: string, env: NodeJS.ProcessEnv, args: string[], apply: boolean): Promise<string> {
    const [command, refs] = args;
    const edit = command === '--track' || command === '--pin';
    if (edit ? args.length !== 2 : args.length !== 1 || !['--auto', '--refresh', '--status', '--rollback'].includes(command!)) {
        throw new Error('Use naru models --track REF[,REF], --pin REF[,REF], --status, --preview, --refresh or --rollback');
    }
    const profile = await nativeModelProfile(root);
    if (!profile) throw new Error('Missing native profile; run naru install');
    const current = selections(profile);
    const save = (models: string[], next: Selection[]) => nativeModels(root, models, profile.models, executable, {
        expectedPreferences: profile.preferences, preferences: { ...profile.preferences, modelUpdates: next },
    });
    if (command === '--status') return profile.models.map(ref => {
        const item = current.find(row => row.reference === ref);
        return `${ref}: ${item?.track ? 'tracking stable releases' : 'pinned'}${item ? ' (subscription check required)' : ''}${item?.previous ? `; rollback to ${item.previous}` : ''}`;
    }).join('\n') || 'No native workers selected.';
    if (edit) {
        const selected = refs!.split(',');
        if (new Set(selected).size !== selected.length || selected.some(ref => !profile.models.includes(ref))) throw new Error('Select distinct exact references from naru models --list');
        const track = command === '--track';
        if (track && selected.some(ref => !release(ref))) throw new Error('Tracking requires a supported versioned model and explicit effort. See docs/model-updates.md.');
        const next = current.filter(item => !selected.includes(item.reference));
        for (const reference of selected) {
            const existing = current.find(item => item.reference === reference);
            if (track || existing) next.push(existing?.track === track ? existing : { reference, track });
        }
        if (apply && !isDeepStrictEqual(next, current)) await save(profile.models, next);
        return `${apply ? '' : 'Dry run: '}${track ? 'Track stable releases' : 'Pin exact'}: ${selected.join(', ')}. No availability or billing check performed.`;
    }
    const rollback = command === '--rollback';
    if (rollback && !current.some(item => item.previous)) throw new Error('No model upgrade to roll back');
    if (!current.length) return command === '--auto' ? '' : 'No tracked workers. Use naru models --track REF[,REF].';
    const notes: string[] = [];
    let next = current;
    const routes = rollback ? null : await qualifiedRoutes(root);
    const start = () => startHostServer(executable, process.cwd(), env, 'catalogue');
    if (!routes) {
        next = current.map(item => item.previous ? { reference: item.previous, track: false } : item);
    } else {
        await verifyNativeHostVersion(executable);
        const server = await start();
        try {
            const catalogue = await fetchHostCatalogue(server.url, process.cwd(), server.headers);
            next = resolveSelections(current, catalogue, routes, notes, profile.models);
            await qualifyUpgrades(root, executable, profile, routes, current, next, apply, notes);
            if (apply && next.every((item, i) => item.reference === current[i]!.reference)) {
                checkInventory(await fetchHostAgents(server.url, process.cwd(), server.headers), projectOc2NativeAgents(profile.models).agents);
            }
        } finally { server.stop(); }
    }
    const models = [...profile.models];
    for (const [i, item] of next.entries()) {
        const from = current[i]!.reference;
        if (item.reference === from) continue;
        models[profile.models.indexOf(from)] = item.reference;
        notes.push(`${from} -> ${item.reference} (${!item.track ? 'rollback and pin' : 'newer qualified stable release, same effort'})`);
    }
    projectOc2NativeAgents(models);
    const changed = !isDeepStrictEqual(models, profile.models);
    if (!changed) notes.push('No qualified upgrades. Kept current workers.');
    if (!apply) return [...notes, 'Dry run; no files changed.'].join('\n');
    if (routes && !isDeepStrictEqual(routes, await qualifiedRoutes(root))) throw new Error('Subscription qualification changed during discovery; retry');
    if (changed) {
        await save(models, next);
        if (rollback) return [...notes, 'Restart OpenCode via naru start to verify billing and registration before dispatch.'].join('\n');
        notes.push('Restart OpenCode to load changes.' + (next.some(item => item.previous) ? ' Undo with naru models --rollback.' : ''));
        try {
            const fresh = await start();
            try { checkInventory(await fetchHostAgents(fresh.url, process.cwd(), fresh.headers), projectOc2NativeAgents(models).agents); }
            finally { fresh.stop(); }
        } catch (error) {
            await nativeModels(root, profile.models, models, executable, {
                expectedPreferences: { ...profile.preferences, modelUpdates: next }, preferences: profile.preferences,
            });
            throw new Error(`Restored previous workers after verification failed: ${error instanceof Error ? error.message : error}. Restart OpenCode before dispatch.`);
        }
    }
    const observed = await nativeModelProfile(root);
    if (!observed || !isDeepStrictEqual(observed.models, models) || !isDeepStrictEqual(selections(observed), changed ? next : current)) throw new Error('Worker preferences changed during verification; retry');
    if (!isDeepStrictEqual(routes, await qualifiedRoutes(root))) throw new Error('Subscription qualification changed during verification; launch paused');
    return [...notes, `Verified ${models.length} workers in a fresh OpenCode host.`].join('\n');
}
