import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Spawn } from './transport.mjs';

const active = new Set<number>();
export type HostReadinessMode = 'mcp' | 'auth' | 'catalogue';
export interface HostReadinessTiming { deadlineMs?: number; requestTimeoutMs?: number; pollIntervalMs?: number; requiredMcpNames?: string[]; readyFiles?: string[] }
export interface HostCatalogueModel { id: string; providerID: string; name: string; reference: string; capabilities: { tools: boolean; input: string[]; output: string[] }; variantIDs: string[] }
export type HostCatalogueExclusion = 'provider-disabled' | 'model-disabled' | 'deprecated' | 'tools-unsupported' | 'text-input-unsupported' | 'text-output-unsupported';
export interface HostCatalogueEntry { id: string; providerID: string; upstreamModelID: string; stable: boolean; name: string; reference: string; variantIDs: string[]; capabilities: { tools: boolean; input: string[]; output: string[] }; limit: { context: number; input?: number; output?: number }; releasedAt: number; eligibility: 'eligible' | 'excluded'; reason?: HostCatalogueExclusion }
export interface HostCatalogue { models: HostCatalogueModel[]; providers: Array<{ id: string; name: string; activation: 'auto' | 'enabled' | 'disabled'; package?: string }>; entries?: HostCatalogueEntry[]; observedAt: string; metadataFreshness: 'unknown'; accountAccess: 'unknown'; source?: { management: 'host-managed-unverified' | 'naru-snapshot'; digest?: string; completedAt?: string; upstreamFreshness: 'unknown' } }

export function nodeSpawner(env: NodeJS.ProcessEnv): Spawn {
    return async (argv, options = {}) => new Promise(resolve => {
        const child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
        child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
        if (child.pid) active.add(child.pid);
        let stdout = '', stderr = '', stdoutBytes = 0, stderrBytes = 0, stdoutTruncated = false, stderrTruncated = false, settled = false, timedOut = false;
        const limit = options.maxBytes ?? 1024 * 1024;
        const kill = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ } };
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true; clearTimeout(timer); kill(); if (child.pid) active.delete(child.pid);
            resolve({ ok: code === 0 && !timedOut && !stdoutTruncated && !stderrTruncated, code, stdout, stderr,
                stdoutTruncated, stderrTruncated, ...(timedOut ? { timedOut: true as const } : {}) });
        };
        const timer = setTimeout(() => { timedOut = true; kill(); finish(null); }, options.timeout ?? 30000);
        child.stdout.on('data', chunk => {
            const value = Buffer.from(chunk); const remaining = Math.max(0, limit - stdoutBytes);
            stdout += value.subarray(0, remaining).toString(); stdoutBytes += value.length;
            if (stdoutBytes > limit) { stdoutTruncated = true; kill(); finish(null); }
        });
        child.stderr.on('data', chunk => {
            const value = Buffer.from(chunk); const remaining = Math.max(0, limit - stderrBytes);
            stderr += value.subarray(0, remaining).toString(); stderrBytes += value.length;
            if (stderrBytes > limit) { stderrTruncated = true; kill(); finish(null); }
        });
        child.on('error', () => finish(null));
        child.on('close', (code, signal) => { if (signal) stderr += `Process terminated by ${signal}`; finish(code); });
        child.stdin.on('error', () => {});
        child.stdin.end(options.input);
    });
}
export function cleanProcessEnvironment(node: string): NodeJS.ProcessEnv {
    return { PATH: `${dirname(node)}:/usr/bin:/bin`, LANG: 'C', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
}
function readinessUrl(url: string, path: string, cwd: string): string {
    return url + path + '?location%5Bdirectory%5D=' + encodeURIComponent(cwd);
}
function requestSignal(deadline: number, requestTimeoutMs: number): AbortSignal {
    return AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now())));
}
async function responseJson(response: Response, message: string): Promise<unknown> {
    if (!response.ok) throw new Error(`${message} (${response.status})`);
    try { return await response.json(); } catch (error) {
        if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw error;
        throw new Error(`${message}: malformed response`);
    }
}
export async function boundedResponseJson(response: Response, message: string, maxBytes = 1024 * 1024): Promise<unknown> {
    if (!response.ok) throw new Error(`${message} (${response.status})`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel(); throw new Error(`${message}: response exceeded the byte limit`); }
    if (!response.body) throw new Error(`${message}: empty response`);
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
    try {
        while (true) {
            const item = await reader.read(); if (item.done) break;
            bytes += item.value.byteLength;
            if (bytes > maxBytes) { await reader.cancel(); throw new Error(`${message}: response exceeded the byte limit`); }
            chunks.push(item.value);
        }
    } finally { reader.releaseLock(); }
    try { return JSON.parse(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')); }
    catch { throw new Error(`${message}: malformed response`); }
}
const providerCatalogueID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const modelCatalogueSegment = /^[a-zA-Z0-9@~][a-zA-Z0-9._:@~-]{0,127}$/;
export function isSafeCatalogueModelID(value: unknown): value is string {
    if (typeof value !== 'string' || value.length > 512 || value.startsWith('/') || value.endsWith('/')) return false;
    // Claude advertises context sizes such as [1m] on the final model segment.
    if (value.length - value.lastIndexOf('/') - 1 > 128) return false;
    const segments = value.replace(/\[[1-9]\d{0,3}[km]\]$/, '').split('/');
    return segments.length <= 16 && segments.every(segment => segment !== '.' && segment !== '..' && modelCatalogueSegment.test(segment));
}
const variantCatalogueID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const unsafeDisplay = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const displayText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !unsafeDisplay.test(value);
const stringArray = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 32 && value.every(item => displayText(item, 64));
export async function fetchHostCatalogue(url: string, cwd: string, headers: Record<string, string>, timing: HostReadinessTiming = {}): Promise<HostCatalogue> {
    const deadline = Date.now() + (timing.deadlineMs ?? 20000), requestTimeoutMs = timing.requestTimeoutMs ?? 5000;
    const get = async (path: string, message: string, maxBytes = 1024 * 1024) => {
        try { return await boundedResponseJson(await fetch(readinessUrl(url, path, cwd), { headers, signal: requestSignal(deadline, requestTimeoutMs) }), message, maxBytes); }
        catch (error) {
            if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw new Error(`${message} timed out; catalogue freshness and account access remain unknown`);
            throw error;
        }
    };
    const providerValue = await get('/api/provider', 'OpenCode provider catalogue failed');
    const modelValue = await get('/api/model', 'OpenCode model catalogue failed', 16 * 1024 * 1024);
    if (!providerValue || typeof providerValue !== 'object' || !('location' in providerValue) || !('data' in providerValue) || !Array.isArray(providerValue.data)
        || !modelValue || typeof modelValue !== 'object' || !('location' in modelValue) || !('data' in modelValue) || !Array.isArray(modelValue.data)) throw new Error('OpenCode catalogue response has an invalid schema');
    const providers: HostCatalogue['providers'] = []; const providerIDs = new Set<string>();
    for (const value of providerValue.data) {
        if (!value || typeof value !== 'object') throw new Error('OpenCode provider catalogue response has an invalid schema');
        const provider = value as Record<string, unknown>;
        if (typeof provider.id !== 'string' || !providerCatalogueID.test(provider.id) || providerIDs.has(provider.id) || !displayText(provider.name, 256)
            || (provider.activation !== 'auto' && provider.activation !== 'enabled' && provider.activation !== 'disabled') || typeof provider.package !== 'string') throw new Error('OpenCode provider catalogue response has an invalid schema');
        providerIDs.add(provider.id); providers.push({ id: provider.id, name: provider.name, activation: provider.activation });
        Object.defineProperty(providers.at(-1)!, 'package', { value: provider.package, enumerable: false });
    }
    const providerMap = new Map(providers.map(provider => [provider.id, provider]));
    const models: HostCatalogueModel[] = []; const entries: HostCatalogueEntry[] = []; const references = new Set<string>();
    for (const value of modelValue.data) {
        if (!value || typeof value !== 'object') throw new Error('OpenCode model catalogue response has an invalid schema');
        const model = value as Record<string, unknown>, capabilities = model.capabilities, limit = model.limit;
        if (!isSafeCatalogueModelID(model.id) || typeof model.modelID !== 'string' || !model.modelID || typeof model.providerID !== 'string' || !providerCatalogueID.test(model.providerID)
            || !displayText(model.name, 256) || !capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)
            || typeof (capabilities as Record<string, unknown>).tools !== 'boolean' || !stringArray((capabilities as Record<string, unknown>).input) || !stringArray((capabilities as Record<string, unknown>).output)
            || !Array.isArray(model.variants) || model.variants.length > 32 || !model.time || typeof model.time !== 'object' || typeof (model.time as Record<string, unknown>).released !== 'number'
            || !Array.isArray(model.cost) || (model.status !== 'alpha' && model.status !== 'beta' && model.status !== 'deprecated' && model.status !== 'active') || typeof model.enabled !== 'boolean'
            || !limit || typeof limit !== 'object' || typeof (limit as Record<string, unknown>).context !== 'number') throw new Error('OpenCode model catalogue response has an invalid schema');
        const variantIDs: string[] = [];
        for (const variantValue of model.variants) {
            if (!variantValue || typeof variantValue !== 'object' || typeof (variantValue as Record<string, unknown>).id !== 'string' || !variantCatalogueID.test((variantValue as Record<string, unknown>).id as string) || variantIDs.includes((variantValue as Record<string, unknown>).id as string)) throw new Error('OpenCode model catalogue response has an invalid schema');
            variantIDs.push((variantValue as Record<string, unknown>).id as string);
        }
        const reference = `${model.providerID}/${model.id}`;
        if (references.has(reference)) throw new Error('OpenCode model catalogue contains duplicate model IDs');
        references.add(reference);
        const capability = capabilities as Record<string, unknown>, provider = providerMap.get(model.providerID);
        if (!provider) throw new Error('OpenCode model catalogue references an unknown provider');
        const reason: HostCatalogueExclusion | undefined = provider.activation === 'disabled' ? 'provider-disabled'
            : !model.enabled ? 'model-disabled' : model.status === 'deprecated' ? 'deprecated' : !capability.tools ? 'tools-unsupported'
                : !(capability.input as string[]).includes('text') ? 'text-input-unsupported' : !(capability.output as string[]).includes('text') ? 'text-output-unsupported' : undefined;
        const normalizedLimit = limit as Record<string, unknown>;
        const entry: HostCatalogueEntry = { id: model.id, providerID: model.providerID, upstreamModelID: model.modelID, stable: model.status === 'active', name: model.name, reference, variantIDs,
            capabilities: { tools: capability.tools as boolean, input: [...capability.input as string[]], output: [...capability.output as string[]] },
            limit: { context: normalizedLimit.context as number, ...(typeof normalizedLimit.input === 'number' ? { input: normalizedLimit.input } : {}), ...(typeof normalizedLimit.output === 'number' ? { output: normalizedLimit.output } : {}) },
            releasedAt: (model.time as Record<string, unknown>).released as number, eligibility: reason ? 'excluded' : 'eligible', ...(reason ? { reason } : {}) };
        Object.defineProperty(entry, 'upstreamModelID', { value: model.modelID, enumerable: false });
        entries.push(entry);
        if (!reason) {
            models.push({ id: model.id, providerID: model.providerID, name: model.name, reference, capabilities: { tools: true, input: [...(capability.input as string[])], output: [...(capability.output as string[])] }, variantIDs });
        }
    }
    return { models, providers, entries, observedAt: new Date().toISOString(), metadataFreshness: 'unknown', accountAccess: 'unknown' };
}

export async function fetchHostAgents(url: string, cwd: string, headers: Record<string, string>): Promise<unknown> {
    const response = await fetch(readinessUrl(url, '/api/agent', cwd), { headers, signal: AbortSignal.timeout(5000), redirect: 'error' });
    return boundedResponseJson(response, 'OpenCode worker inventory failed', 16 * 1024 * 1024);
}

export async function fetchHostIntegrations(url: string, cwd: string, headers: Record<string, string>) {
    // An unscoped request can see a different, still-loading OpenCode catalogue.
    const response = await fetch(readinessUrl(url, '/api/integration', cwd), { headers, signal: AbortSignal.timeout(5000), redirect: 'error' });
    const inventory = await boundedResponseJson(response, 'OpenCode connection inventory failed', 2 * 1024 * 1024);
    if (!inventory || typeof inventory !== 'object' || !('data' in inventory) || !Array.isArray(inventory.data))
        throw new Error('Missing OpenCode connection inventory');
    return inventory.data;
}

const authMethodTypes = new Set(['command', 'env', 'key', 'oauth']);
const interactiveAuthMethodTypes = new Set(['command', 'key', 'oauth']);
export async function waitForHostReadiness(url: string, cwd: string, headers: Record<string, string>, mode: HostReadinessMode, timing: HostReadinessTiming = {}): Promise<void> {
    const deadline = Date.now() + (timing.deadlineMs ?? 20000);
    const requestTimeoutMs = timing.requestTimeoutMs ?? 5000;
    const pollIntervalMs = timing.pollIntervalMs ?? 200;
    const activate = async () => {
        let response: Response;
        try {
            response = await fetch(readinessUrl(url, '/api/plugin/await-activation', cwd), { method: 'POST', headers, signal: requestSignal(deadline, requestTimeoutMs) });
        } catch (error) {
            if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) throw new Error('OpenCode catalogue activation timed out');
            throw new Error('OpenCode catalogue activation failed');
        }
        if (response.status === 404) {
            await response.body?.cancel();
            while (Date.now() < deadline) {
                try {
                    const plugins = await fetch(readinessUrl(url, '/api/plugin', cwd), { headers, signal: requestSignal(deadline, requestTimeoutMs) });
                    const value = await responseJson(plugins, 'OpenCode catalogue activation failed') as { data?: unknown };
                    if (!Array.isArray(value?.data)) throw new Error('OpenCode catalogue activation failed: malformed plugin response');
                    if (value.data.length) return;
                } catch (error) {
                    if (!(error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) throw error;
                }
                await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()))));
            }
            throw new Error('OpenCode catalogue activation timed out');
        }
        await response.body?.cancel();
        if (response.status !== 204) throw new Error(`OpenCode catalogue activation failed (${response.status})`);
    };
    if (mode === 'catalogue') {
        await activate();
        return;
    }
    if (mode === 'auth') {
        try {
            // Remote auth commands use the server's startup directory and do not send a location override.
            const response = await fetch(url + '/api/model/default', { headers, signal: requestSignal(deadline, requestTimeoutMs) });
            await response.body?.cancel();
        } catch { /* This endpoint is only a catalogue activation hint. */ }
        while (Date.now() < deadline) {
            let response: Response;
            try { response = await fetch(url + '/api/integration', { headers, signal: requestSignal(deadline, requestTimeoutMs) }); }
            catch (error) {
                if (!(error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) throw error;
                if (Date.now() >= deadline) break;
                await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()))));
                continue;
            }
            const value = await responseJson(response, 'Private OpenCode auth readiness failed');
            if (!value || typeof value !== 'object' || !('data' in value) || !Array.isArray(value.data)) throw new Error('Private OpenCode auth readiness failed: malformed response');
            const integrations = value.data as unknown[];
            let interactive = false;
            for (const integration of integrations) {
                if (!integration || typeof integration !== 'object' || !('methods' in integration) || !Array.isArray(integration.methods)) throw new Error('Private OpenCode auth readiness failed: malformed response');
                for (const method of integration.methods) {
                    if (!method || typeof method !== 'object' || !('type' in method) || typeof method.type !== 'string') throw new Error('Private OpenCode auth readiness failed: malformed response');
                    if (!authMethodTypes.has(method.type)) throw new Error('Private OpenCode auth readiness failed: malformed response');
                    if (interactiveAuthMethodTypes.has(method.type)) interactive = true;
                }
            }
            if (interactive) return;
            await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()))));
        }
        throw new Error('OpenCode authentication integrations readiness timed out');
    }
    await activate();
    const required = timing.requiredMcpNames ?? ['naru'];
    const readyFiles = timing.readyFiles ?? [];
    let connectedAt = 0, observations = 0;
    for (let attempt = 0; attempt < 100 && Date.now() < deadline; attempt++) {
        const response = await fetch(readinessUrl(url, '/api/mcp', cwd), { headers, signal: requestSignal(deadline, requestTimeoutMs) });
        const value = await responseJson(response, 'Private OpenCode readiness failed') as { data?: Array<{ name: string; status: { status: string; error?: string } }> };
        const servers = required.map(name => value.data?.find(item => item.name === name));
        const failed = servers.find(server => server?.status.status === 'failed');
        if (failed) throw new Error(`Required Naru MCP server ${failed.name} failed to connect${failed.status.error ? `: ${failed.status.error.slice(0, 512)}` : ''}`);
        if (servers.every(server => server?.status.status === 'connected')) {
            if (!connectedAt) connectedAt = Date.now();
            observations++;
            const toolsListed = (await Promise.all(readyFiles.map(path => access(path).then(() => true, () => false)))).every(Boolean);
            if (observations >= 2 && Date.now() - connectedAt >= 150 && toolsListed) return;
        } else { connectedAt = 0; observations = 0; }
        await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()))));
    }
    throw new Error('Naru MCP readiness timed out');
}
export async function startHostServer(executable: string, cwd: string, environment: NodeJS.ProcessEnv, readiness: HostReadinessMode = 'mcp', timing: HostReadinessTiming = {}) {
    const password = randomBytes(32).toString('hex');
    const env: NodeJS.ProcessEnv = { ...environment, OPENCODE_PASSWORD: password };
    if (readiness === 'mcp') for (const path of (env.NARU_PREVIEW_MCP_READY_FILES ?? '').split(':').filter(Boolean)) await rm(path, { force: true });
    const child = spawn(executable, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (child.pid) active.add(child.pid);
    const stop = () => { child.stdin.end(); if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} active.delete(child.pid); } };
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.once('close', () => { if (child.pid) active.delete(child.pid); });
    try {
        const url = await new Promise<string>((resolve, reject) => {
            let buffer = '';
            const timeout = setTimeout(() => reject(new Error('Private OpenCode server startup timed out')), 20000);
            const finish = (value?: string) => { clearTimeout(timeout); if (value) resolve(value); else reject(new Error('Private OpenCode server failed to start')); };
            child.once('error', () => finish()); child.once('close', () => finish());
            child.stdout.on('data', chunk => {
                buffer += chunk.toString();
                if (buffer.length > 8192) { finish(); return; }
                for (const line of buffer.split('\n')) {
                    try { const parsed = JSON.parse(line); if (typeof parsed.url === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(parsed.url)) { finish(parsed.url); return; } } catch {}
                }
            });
        });
        const headers = { authorization: 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64') };
        await waitForHostReadiness(url, cwd, headers, readiness, { ...timing,
            requiredMcpNames: (env.NARU_PREVIEW_REQUIRED_MCP ?? 'naru').split(',').filter(Boolean),
            readyFiles: (env.NARU_PREVIEW_MCP_READY_FILES ?? '').split(':').filter(Boolean),
        });
        return { url, env, headers, stop };
    } catch (error) { stop(); throw error; }
}
