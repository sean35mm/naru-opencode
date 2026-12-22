import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { WizardPrompt } from './configure-wizard.mjs';
import { boundedResponseJson, fetchHostAgents, fetchHostCatalogue, startHostServer, type HostCatalogue } from './host-process.mjs';
import { defaultNativeConfigRoot, nativeModelProfile, nativeModels, verifyNativeHostVersion } from './native-install.mjs';
import { checkInventory, projectOc2NativeAgents } from './oc2-native-projection.mjs';
import { withReviewHost } from './review-inference.mjs';
import { replaceReviewModels, reviewSettings } from './review-settings.mjs';
import { isPlainObject, safeError } from './validate.mjs';

interface Updates { providers: string[]; pinned: string[]; previous: Record<string, string>; failed: Record<string, number> }

const providerNames: Record<string, string> = { openai: 'OpenAI', xai: 'xAI', 'opencode-go': 'OpenCode Go', 'claude-agent': 'Claude Agent' };
// Fable is left out because some plans bill it as pay-as-you-go credits.
const versioned = /^(openai\/gpt-|xai\/grok-|opencode-go\/(?:grok-|deepseek-v|glm-|kimi-k|qwen|minimax-m)|claude-agent\/(?:claude-)?(?:opus|sonnet|haiku)-)([1-9]\d{0,3})(?:[.-](\d{1,3}))?((?:-[a-z]+)*)#([a-z]+)$/;
const retryAfterMs = 24 * 60 * 60 * 1000;

// Two references are the same line when only the version differs, including suffix and effort.
function release(reference: string) {
    const match = versioned.exec(reference);
    if (!match) return null;
    const [, prefix, major, minor = '0', suffix, effort] = match;
    return { provider: prefix!.split('/')[0]!, line: `${prefix}*${suffix}#${effort}`, version: Number(major) * 1000 + Number(minor), effort: effort! };
}

const modelOf = (reference: string) => reference.split('#')[0]!;

function readUpdates(preferences: Record<string, unknown>): Updates {
    const value = preferences.automaticUpdates;
    if (value === undefined) return { providers: [], pinned: [], previous: {}, failed: {} };
    const strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === 'string');
    if (!isPlainObject(value) || !strings(value.providers) || !strings(value.pinned) || !isPlainObject(value.previous) || !isPlainObject(value.failed)
        || !strings(Object.values(value.previous)) || !Object.values(value.failed).every(Number.isFinite)) throw new Error('Invalid automatic update preferences');
    return value as unknown as Updates;
}

// Never create a duplicate when a list already contains the replacement.
function replaceAll(references: readonly string[], changes: ReadonlyMap<string, string>) {
    const next = [...references];
    for (const [i, reference] of references.entries()) {
        const replacement = changes.get(reference);
        if (replacement && !next.includes(replacement)) next[i] = replacement;
    }
    return next;
}

function findUpgrades(references: Iterable<string>, catalogue: HostCatalogue, { providers, pinned }: Updates, notes: Set<string>) {
    const entries = catalogue.entries ?? [], upgrades = new Map<string, string>();
    const available = entries.filter(entry => entry.stable && entry.eligibility === 'eligible'
        && (entry.id === entry.upstreamModelID || entry.id === `${entry.upstreamModelID}-fast`));
    for (const reference of references) {
        const current = release(reference);
        if (!current || !providers.includes(current.provider) || pinned.includes(reference)) continue;
        const releasedAt = entries.find(entry => entry.reference === modelOf(reference))?.releasedAt ?? 0;
        let newest = current.version;
        for (const entry of available) {
            const candidate = `${entry.reference}#${current.effort}`, next = release(candidate);
            // Grok 4.20 came out before 4.3, so a larger number alone does not mean newer.
            if (next?.line !== current.line || next.version <= newest || entry.releasedAt < releasedAt) continue;
            if (!entry.variantIDs.includes(current.effort)) {
                notes.add(`Skipped ${entry.reference}: it has no ${current.effort} effort.`);
                continue;
            }
            newest = next.version;
            upgrades.set(reference, candidate);
        }
    }
    return upgrades;
}

type GoModel = { id: string; go: { monthly_usage: Record<string, number> | null }; cost: { text: { input: { price: number; cache?: { read?: number } }; output: { price: number } } } };

// Go models share one allowance. Each lists the monthly usage it would get alone, so price divided by that is how fast it drains.
async function goDrain() {
    const response = await fetch('https://opencode.ai/inference/go/v1/models', { signal: AbortSignal.timeout(5000), redirect: 'error' });
    const { data } = await boundedResponseJson(response, 'OpenCode Go model list failed', 4 * 1024 * 1024) as { data: GoModel[] };
    return new Map(data.map(({ id, go, cost: { text } }) => [`opencode-go/${id}`, ['go', 'go-plus', 'go-teams'].flatMap(plan =>
        [text.input.price, text.input.cache?.read, text.output.price].map(price => Number(price) / Number(go.monthly_usage?.[plan])))]));
}

// Naru cannot see the plan or the token mix, so compare the worst case. Returns nothing when the new model costs about the same.
function drainWarning(from: string, to: string, drain: Map<string, number[]>) {
    const before = drain.get(from), after = drain.get(to) ?? [];
    const ratio = Math.max(...after.map((value, i) => value / (before?.[i] ?? NaN)).filter(value => !Number.isNaN(value)));
    if (!Number.isFinite(ratio)) return `Naru could not check how fast ${to} uses your OpenCode Go allowance compared with ${from}`;
    if (ratio >= 1.5) return `${to} can use your OpenCode Go allowance up to about ${Number(ratio.toPrecision(2))} times faster than ${from}`;
}

// Returns the failure per model, or null when the subscription answered with that exact model.
async function checkAccess(references: string[], executable: string) {
    return withReviewHost(async (_models, infer) => new Map(await Promise.all(references.map(async (model): Promise<[string, string | null]> => {
        try {
            await Promise.race([
                infer({ model, repositories: [], subscriptionOnly: true }, 'Reply with OK.'),
                delay(60_000, undefined, { ref: false }).then(() => { throw new Error('no answer within a minute'); }),
            ]);
            return [modelOf(model), null];
        } catch (error) { return [modelOf(model), safeError(error)]; }
    }))), executable);
}

export async function chooseUpdates(prompt: WizardPrompt, preferences: Record<string, unknown>, models: string[]) {
    const updates = readUpdates(preferences);
    const offered = Object.keys(providerNames).filter(id => models.some(ref => release(ref)?.provider === id));
    if (!offered.length) return preferences;
    prompt.message('Naru can switch to new versions of the same models when you run naru start.\nIt sends one short message first to check that your account has access. This also updates your PR review models.');
    const providers = updates.providers.filter(id => !offered.includes(id));
    for (const id of offered) {
        const choices = [{ value: 'no', label: 'No, keep these versions' }, { value: 'yes', label: 'Yes, use new versions' }];
        if (updates.providers.includes(id)) choices.reverse();
        if (await prompt.choose(`Update ${providerNames[id]} models automatically?`, choices) === 'yes') providers.push(id);
    }
    return isDeepStrictEqual(new Set(providers), new Set(updates.providers)) ? preferences : { ...preferences, automaticUpdates: { ...updates, providers } };
}

export async function manageModels(root: string, executable: string, env: NodeJS.ProcessEnv, args: string[], apply: boolean): Promise<string> {
    const [command, value] = args;
    const edit = command === '--track' || command === '--pin';
    if (edit ? args.length !== 2 : args.length !== 1 || !['--auto', '--refresh', '--status', '--rollback'].includes(command!)) {
        throw new Error('Use naru models --track PROVIDER[,PROVIDER], --pin PROVIDER|REF[,...], --status, --preview, --refresh or --rollback');
    }
    const profile = await nativeModelProfile(root);
    if (!profile) throw new Error('Missing native profile; run naru install');
    const updates = readUpdates(profile.preferences);
    // Review settings belong to the user, not to an alternate --dir install.
    const routes = root === defaultNativeConfigRoot() ? (await reviewSettings())?.reviewers.map(route => route.model) ?? [] : [];
    const references = new Set([...profile.models, ...routes]);
    const save = (models: string[], next: Updates) => nativeModels(root, models, profile.models, executable, {
        expectedPreferences: profile.preferences, preferences: { ...profile.preferences, automaticUpdates: next },
    });
    // Naru 2.0.0 tracked single workers through an approval file. Say so instead of silently stopping.
    const legacy = Array.isArray(profile.preferences.modelUpdates) && profile.preferences.modelUpdates.length > 0;
    const off = `Automatic updates are off. Turn them on with naru configure or naru models --track PROVIDER.${legacy ? ' Tracking set up in Naru 2.0.0 no longer applies.' : ''}`;

    if (command === '--status') {
        const lines = [...references].map(ref => {
            const current = release(ref);
            const state = !current ? 'no version to update' : updates.pinned.includes(ref) ? 'pinned'
                : updates.providers.includes(current.provider) ? 'updates automatically' : 'updates off';
            const use = !profile.models.includes(ref) ? ' (reviews only)' : routes.includes(ref) ? ' (worker and reviews)' : '';
            return `${ref}${use}: ${state}${updates.previous[ref] ? `; was ${updates.previous[ref]}` : ''}`;
        });
        for (const [model, at] of Object.entries(updates.failed)) lines.push(`${model}: access check failed ${new Date(at).toISOString()}`);
        if (!updates.providers.length) lines.push(off);
        return lines.join('\n');
    }
    if (!profile.models.length) {
        if (command === '--auto') return '';
        throw new Error('No workers selected. Run naru configure first.');
    }
    if (edit) {
        const selected = value!.split(',');
        const unknown = selected.filter(item => !Object.hasOwn(providerNames, item) && (command === '--track' || !references.has(item)));
        if (unknown.length) throw new Error(`Unknown ${command === '--track' ? 'provider' : 'provider or model'}: ${unknown.join(', ')}. Providers: ${Object.keys(providerNames).join(', ')}`);
        const next = { ...updates, providers: updates.providers.filter(id => !selected.includes(id)) };
        if (command === '--track') {
            next.providers.push(...new Set(selected));
            next.pinned = updates.pinned.filter(ref => !selected.includes(release(ref)?.provider ?? ''));
        } else next.pinned = [...new Set([...updates.pinned, ...selected.filter(item => references.has(item))])];
        if (apply) await save(profile.models, next);
        return `${apply ? '' : 'Dry run: '}${command === '--track' ? 'Update automatically' : 'Keep current versions'}: ${selected.join(', ')}`;
    }

    const notes = new Set<string>(), failed = { ...updates.failed };
    let changes: Map<string, string>;
    const rollback = command === '--rollback';
    if (rollback) {
        changes = new Map(Object.entries(updates.previous).filter(([ref]) => references.has(ref)));
        if (!changes.size) throw new Error('No model upgrade to roll back');
    } else {
        if (!updates.providers.length) return command === '--auto' && !legacy ? '' : off;
        await verifyNativeHostVersion(executable);
        const server = await startHostServer(executable, process.cwd(), env, 'catalogue');
        try {
            changes = findUpgrades(references, await fetchHostCatalogue(server.url, process.cwd(), server.headers), updates, notes);
        } finally { server.stop(); }
        for (const [from, to] of changes) {
            const model = modelOf(to);
            // Two saved versions of one line cannot both become the same model.
            if (![profile.models, routes].some(list => list.includes(from) && !list.includes(to))
                || [...changes].some(([other, target]) => other !== from && target === to)) changes.delete(from);
            else if (command === '--auto' && Date.now() - (failed[model] ?? 0) < retryAfterMs) {
                notes.add(`Skipped ${model}: it failed an access check in the last day. Try again now with naru models --refresh.`);
                changes.delete(from);
            }
        }
        const goChanges = [...changes].filter(([from]) => from.startsWith('opencode-go/'));
        if (goChanges.length) {
            const drain = await goDrain().catch(() => new Map<string, number[]>()), warnings = new Set<string>();
            for (const [from, to] of goChanges) {
                const warning = drainWarning(modelOf(from), modelOf(to), drain);
                if (!warning) continue;
                if (command === '--auto') {
                    notes.add(`Kept ${modelOf(from)}: ${warning}. To switch anyway, run naru models --refresh.`);
                    changes.delete(from);
                } else warnings.add(`Warning: ${warning}.`);
            }
            // Say this before the switch, not in the summary after it.
            if (warnings.size) process.stderr.write([...warnings].join('\n') + '\n');
        }
        if (apply && changes.size) {
            // Efforts of one model share its access, so send one message per model.
            const checks = new Map([...changes.values()].map(ref => [modelOf(ref), ref]));
            process.stderr.write(`Checking access to ${[...checks.keys()].join(', ')}. This can take up to a minute.\n`);
            const results = await checkAccess([...checks.values()], executable);
            for (const [from, to] of changes) {
                const model = modelOf(to), reason = results.get(model);
                delete failed[model];
                if (!reason) continue;
                failed[model] = Date.now();
                notes.add(`Kept ${from}: ${model} failed its access check (${reason}).`);
                changes.delete(from);
            }
        }
    }

    const models = replaceAll(profile.models, changes), reviewModels = replaceAll(routes, changes);
    for (const [from, to] of changes) notes.add(`${from} -> ${to}${apply || rollback ? '' : ' (after an access check)'}`);
    if (!apply) return [...notes, ...(changes.size ? [] : ['No newer versions.']), 'Dry run; no files changed.'].join('\n');

    const remaining = new Set([...models, ...reviewModels]);
    const previous = Object.fromEntries([...Object.entries(updates.previous), ...(rollback ? [] : [...changes].map(([from, to]) => [to, from]))]
        .filter(([ref]) => remaining.has(ref!)));
    // Pin the whole line, or another saved version of it would move to the rejected model on the next start.
    const lines = new Set([...changes.values()].map(ref => release(ref)?.line));
    const pinned = rollback ? [...new Set([...updates.pinned, ...[...remaining].filter(ref => lines.has(release(ref)?.line))])] : updates.pinned;
    const next: Updates = { ...updates, previous, failed, pinned };
    if (!isDeepStrictEqual(next, updates)) await save(models, next);
    if (!isDeepStrictEqual(models, profile.models)) {
        try {
            const fresh = await startHostServer(executable, process.cwd(), env, 'catalogue');
            try { checkInventory(await fetchHostAgents(fresh.url, process.cwd(), fresh.headers), projectOc2NativeAgents(models).agents); }
            finally { fresh.stop(); }
        } catch (error) {
            await nativeModels(root, profile.models, models, executable, {
                expectedPreferences: { ...profile.preferences, automaticUpdates: next }, preferences: profile.preferences,
            });
            throw new Error(`Restored your previous models because OpenCode did not load the new ones: ${safeError(error)}`);
        }
    }
    if (!isDeepStrictEqual(reviewModels, routes)) await replaceReviewModels(current => replaceAll(current, changes));
    if (changes.size) notes.add(`Restart any open OpenCode sessions to use the new models.${rollback ? '' : ' Undo with naru models --rollback.'}`);
    else if (command !== '--auto') notes.add('No newer versions to switch to.');
    return [...notes].join('\n');
}
