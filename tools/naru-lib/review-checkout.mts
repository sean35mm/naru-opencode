import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeSpawner } from './host-process.mjs';
import { validRepository } from './review-inference.mjs';
import type { Spawn } from './transport.mjs';
import { is40HexSha, isSafeRelativePath, stripSecrets } from './validate.mjs';

const maxFile = 512 * 1024;
const maxTree = 64 * 1024 * 1024;

function checkoutSpawner() {
    const { HOME, PATH, USER, GH_TOKEN, GITHUB_TOKEN, GH_CONFIG_DIR, XDG_CONFIG_HOME } = process.env;
    return nodeSpawner({ HOME, PATH, USER, GH_TOKEN, GITHUB_TOKEN, GH_CONFIG_DIR, XDG_CONFIG_HOME,
        GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'https' });
}

// Only the parent touches Git. OpenCode gets a bounded text view, never a path to the checkout.
export async function loadReviewCheckout(repository: string, headSha: string, spawn: Spawn = checkoutSpawner()) {
    if (!validRepository(repository) || !is40HexSha(headSha)) throw new Error('Invalid checkout target');
    const cwd = await mkdtemp(join(tmpdir(), 'naru-checkout-'));
    async function git(args: string[], input?: string) {
        const result = await spawn(['git', ...args], { cwd, input, timeout: 120000, maxBytes: 8 * 1024 * 1024 });
        if (!result.ok) throw new Error(`Review checkout failed during ${args.includes('fetch') ? 'fetch' : args[0]}`);
        return result.stdout;
    }
    try {
        await git(['init', '--quiet', '--template=']);
        await git(['-c', 'credential.helper=!gh auth git-credential', '-c', 'http.followRedirects=false', 'fetch',
            '--quiet', '--no-tags', '--no-recurse-submodules', '--depth=1', `https://github.com/${repository}.git`, headSha]);
        if ((await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim() !== headSha.toLowerCase())
            throw new Error('Review checkout revision mismatch');
        const tree = await git(['ls-tree', '-rlz', headSha]);
        const blobs = new Map<string, string>();
        const modes = new Map<string, string>();
        let bytes = 0;
        for (const row of tree.split('\0')) {
            const match = /^(100(?:644|755)) blob ([a-f0-9]{40}) +([0-9]+)\t(.+)$/.exec(row);
            if (!match) continue; // No symlinks or submodules.
            const [, mode, oid, size, path] = match;
            if (!isSafeRelativePath(path) || path.includes('\\') || path.includes('\uFFFD') || stripSecrets(path) !== path) continue;
            modes.set(path, mode!);
            if (path.split('/').some(p => p.startsWith('.')) || /^(?:.*\/)?(?:agents|claude|context)\.md$/i.test(path)
                || Number(size) > maxFile) continue;
            bytes += Number(size);
            if (bytes > maxTree || blobs.size >= 20000) throw new Error('Review checkout exceeds source limits');
            blobs.set(path, oid!);
        }
        if (!blobs.size) throw new Error('No readable checkout files');
        await git(['read-tree', headSha]);
        await git(['checkout-index', '-z', '--stdin'], [...blobs.keys()].join('\0') + '\0');
        const files = new Map<string, string>();
        for (const [path, oid] of blobs) {
            const data = await readFile(join(cwd, path));
            if (data.includes(0) || !data.length) continue;
            if (createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex') !== oid)
                throw new Error('Review checkout content differs from Git');
            const text = data.toString('utf8');
            if (text.includes('\uFFFD') || /-----BEGIN [^\n]*PRIVATE KEY-----/.test(text)) continue;
            files.set(path, stripSecrets(text));
        }
        return { repository, headSha, files, modes };
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
}
