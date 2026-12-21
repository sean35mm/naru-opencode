#!/usr/bin/env node
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultNativeConfigRoot, installNative, nativeModelProfile, nativeModels, uninstallNative, validateNativeExecutable, verifyNativeHostVersion } from './naru-lib/native-install.mjs';
import { boundedResponseJson, fetchHostCatalogue, startHostServer } from './naru-lib/host-process.mjs';
import { configureWorkers, selectValidModels, TerminalWizardPrompt, WizardCancelled } from './naru-lib/configure-wizard.mjs';
import { projectOc2NativeAgents } from './naru-lib/oc2-native-projection.mjs';
import { manageModels, selections } from './naru-lib/model-updates.mjs';

export async function runNative(argv: string[], sourceRoot: string): Promise<void> {
    let root = defaultNativeConfigRoot(), apply = false, dryRun = false, executable = 'opencode';
    const args: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--dir') {
            if (!argv[i + 1] || argv[i + 1]!.startsWith('-')) throw new Error('--dir requires a directory');
            root = resolve(argv[++i]!);
        } else if (argv[i] === '--opencode') {
            const value = argv[++i];
            if (!value || !isAbsolute(value)) throw new Error('--opencode requires an absolute executable path');
            executable = value;
        } else if (argv[i] === '--apply') apply = true;
        else if (argv[i] === '--dry-run' || argv[i] === '--preview') dryRun = true;
        else args.push(argv[i]!);
    }
    if (apply && dryRun) throw new Error('--dry-run and --apply cannot be combined');
    apply = !dryRun; // mutating commands apply by default; --apply is accepted as a no-op
    await validateNativeExecutable(executable);
    const command = args.shift() ?? 'install';
    const catalogueEnv = root === defaultNativeConfigRoot() ? process.env : { ...process.env, OPENCODE_CONFIG_DIR: root };
    if (command === 'install') {
        if (args.length) throw new Error(`Unsupported native install option: ${args[0]}`);
        process.stdout.write(await installNative(root, sourceRoot, apply, undefined, {}, executable) + '\n');
    } else if (command === 'uninstall') {
        if (args.length) throw new Error(`Unsupported native uninstall option: ${args[0]}`);
        const result = await uninstallNative(root, apply);
        process.stdout.write(result.text + '\n');
        // bin/naru reads 3 as "nothing to confirm" and exits 0.
        if (!result.installed) process.exitCode = 3;
    } else if (command === 'models' || command === 'configure') {
        if (command === 'models' && args.length === 1 && args[0] === '--list') {
            const models = await nativeModels(root);
            process.stdout.write(models.length ? models.join('\n') + '\n' : 'No native workers selected. Run naru configure or naru models --set REF[,REF].\n');
            return;
        }
        if (command === 'models' && args[0] !== '--set' && (args.length || dryRun)) {
            const result = await manageModels(root, executable, catalogueEnv, args.length ? args : ['--refresh'], apply);
            if (result) process.stdout.write(result + '\n');
            return;
        }
        let selected: string[];
        const profile = await nativeModelProfile(root);
        const existing = profile?.models ?? [];
        await verifyNativeHostVersion(executable);
        if (command === 'models' && args.length === 2 && args[0] === '--set') {
            selected = args[1]!.split(',');
            if (!selected.length || selected.some(value => !value)) throw new Error('models --set requires exact comma-separated references');
            projectOc2NativeAgents(selected);
        } else if (!args.length && process.stdin.isTTY && process.stdout.isTTY) {
            const server = await startHostServer(executable, process.cwd(), catalogueEnv, 'catalogue');
            let catalogue, integrations: unknown;
            try {
                catalogue = await fetchHostCatalogue(server.url, process.cwd(), server.headers);
                if (command === 'configure') {
                    try {
                        const response = await fetch(`${server.url}/api/integration`, { headers: server.headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
                        const inventory = await boundedResponseJson(response, 'OpenCode connection inventory failed');
                        if (inventory && typeof inventory === 'object' && 'data' in inventory) integrations = inventory.data;
                    } catch {
                        process.stderr.write('Cannot check OpenCode connections. Recommendations unavailable.\n');
                    }
                }
            } finally { server.stop(); }
            const prompt = new TerminalWizardPrompt();
            if (command === 'configure') {
                const draft = await configureWorkers(prompt, catalogue, integrations, existing, apply);
                if (!draft) { prompt.message('Saved workers unchanged.'); return; }
                selected = draft;
            } else {
                selected = await selectValidModels(prompt, catalogue.models, existing);
                if (apply && !await prompt.confirm('Save these native worker models?')) throw new WizardCancelled();
            }
        } else throw new Error('Use naru configure in a terminal, or naru models --set REF[,REF] / --list');
        if (!apply) { process.stdout.write(`Native worker pool dry run: ${selected.join(', ')}\nDry run; no files changed. Rerun without --dry-run to apply.${command === 'models' ? ' Availability not checked.' : ''}\n`); return; }
        const update = command === 'configure' && profile ? {
            expectedPreferences: profile.preferences,
            preferences: { ...profile.preferences, modelUpdates: selections(profile).filter(item => selected.includes(item.reference)) },
        } : undefined;
        const saved = await nativeModels(root, selected, existing, executable, update);
        process.stdout.write(`Saved native worker configuration: ${saved.join(', ')}\n${command === 'models' ? 'Availability not checked. ' : ''}Restart OpenCode to load changes.\n`);
    } else throw new Error(`Unknown native command: ${command}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const sourceRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
    runNative(process.argv.slice(2), sourceRoot).catch(error => {
        process.stderr.write(`naru: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}
