import * as vscode from 'vscode';
import { fs } from '../../fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import * as nativeFs from 'fs';
import { execWsl, execWslSync } from '../../wsl';
import { refreshExplorer } from '../clusterprovider/common/explorer';
import { getActiveKubeconfig, getUseWsl, suppressKubeconfigNotFound } from '../config/config';
import { mkdirp } from 'mkdirp';

interface Named {
    name: string;
}

interface ContextEntry extends Named {
    context?: {
        cluster?: string;
        user?: string;
        namespace?: string;
    };
}

interface Config {
    clusters?: Named[];
    contexts?: ContextEntry[];
    users?: Named[];
    "current-context"?: string;
}

export interface HostKubeconfigPath {
    readonly pathType: 'host';
    readonly hostPath: string;
}

export interface WSLKubeconfigPath {
    readonly pathType: 'wsl';
    readonly wslPath: string;
}

export type KubeconfigPath = HostKubeconfigPath | WSLKubeconfigPath;

export function getKubeconfigFiles(kubeconfigPath: KubeconfigPath): string[] {
    const files = kubeconfigPath.pathType === 'host' ? kubeconfigPath.hostPath : kubeconfigPath.wslPath;
    return files.split(kubeconfigPath.pathType === 'host' ? path.delimiter : ':').filter((file) => file.length > 0);
}

export async function hasExistingKubeconfigFile(kubeconfigPath: KubeconfigPath): Promise<boolean> {
    for (const file of getKubeconfigFiles(kubeconfigPath)) {
        if (kubeconfigPath.pathType === 'host') {
            if (await fs.existsAsync(file)) {
                return true;
            }
            continue;
        }
        const result = await execWsl(['test', '-e', file]);
        if (result.code === 0) {
            return true;
        }
        if (result.code !== 1) {
            throw new Error(`Unable to check kubeconfig in WSL (exit ${result.code}): ${result.stderr.trim()}`);
        }
    }
    return false;
}

function kubeconfigSettings(): string {
    return JSON.stringify([getUseWsl(), getActiveKubeconfig()]);
}

// Calls the listener when a settings change selects a different kubeconfig.
export function onDidChangeKubeconfigSettings(listener: () => void): vscode.Disposable {
    let current = kubeconfigSettings();
    return vscode.workspace.onDidChangeConfiguration(() => {
        const next = kubeconfigSettings();
        if (next !== current) {
            current = next;
            listener();
        }
    });
}

export async function warnIfKubeconfigMissing(onAddKubeconfig: () => Promise<void>): Promise<void> {
    if (suppressKubeconfigNotFound()) {
        return;
    }
    const settings = kubeconfigSettings();
    const isCurrent = () => settings === kubeconfigSettings();
    const kc = getKubeconfigPath();
    if (await hasExistingKubeconfigFile(kc) || !isCurrent()) {
        return;
    }
    const choice = await vscode.window.showWarningMessage(
        `Kubeconfig not found at: ${kc.pathType === 'host' ? kc.hostPath : kc.wslPath}. Add a new one?`,
        'Add',
        'Cancel'
    );
    if (choice === 'Add' && isCurrent()) {
        await onAddKubeconfig();
    }
}

export async function loadKubeconfig(): Promise<any> {
    const kubernetes = await import('@kubernetes/client-node');
    const kubeconfig = new kubernetes.KubeConfig();
    const kubeconfigPath = getKubeconfigPath();

    const files = getKubeconfigFiles(kubeconfigPath);
    if (files.length === 0) {
        throw new Error('No kubeconfig paths specified');
    }
    let currentContext: string | undefined;
    for (const file of new Set(files)) {
        const source = new kubernetes.KubeConfig();
        try {
            if (kubeconfigPath.pathType === 'host') {
                if (!nativeFs.readFileSync(file, 'utf8').trim()) { continue; }
                source.loadFromFile(file);
            } else {
                const result = execWslSync(['env', 'LC_ALL=C', 'cat', '--', file]);
                if (result.code !== 0) {
                    if (result.code === 1 && result.stderr.trimEnd().endsWith(': No such file or directory')) { continue; }
                    throw new Error(`Error code: ${result.code}. Error output: ${result.stderr.trim()}`);
                }
                if (!result.stdout.trim()) { continue; }
                source.loadFromString(result.stdout);
            }
        } catch (error) {
            if (kubeconfigPath.pathType === 'host' && (error as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
            throw new Error(`Unable to load kubeconfig at path '${file}': ${error instanceof Error ? error.message : String(error)}`);
        }
        for (const cluster of source.getClusters()) {
            if (!kubeconfig.getCluster(cluster.name)) { kubeconfig.addCluster(cluster); }
        }
        for (const user of source.getUsers()) {
            if (!kubeconfig.getUser(user.name)) { kubeconfig.addUser(user); }
        }
        for (const context of source.getContexts()) {
            if (!kubeconfig.getContextObject(context.name)) { kubeconfig.addContext(context); }
        }
        currentContext ||= source.getCurrentContext();
    }
    if (currentContext) {
        kubeconfig.setCurrentContext(currentContext);
    }

    return kubeconfig;
}

export function getKubeconfigPath(): KubeconfigPath {
    // If the user specified a kubeconfig path -WSL or not-, let's use it.
    let kubeconfigPath: string | undefined = getActiveKubeconfig();

    if (getUseWsl()) {
        if (!kubeconfigPath) {
            // User is using WSL: we want to use the same default that kubectl uses on Linux ($KUBECONFIG or home directory).
            // Fixed script expands guest variables without evaluating their contents.
            const result = execWslSync(['sh', '-c', 'printf "%s" "${KUBECONFIG:-$HOME/.kube/config}"']);
            if (result.code !== 0) {
                throw new Error(`Impossible to retrieve the kubeconfig path from WSL. Error code: ${result.code}. Error output: ${result.stderr.trim()}`);
            }
            kubeconfigPath = result.stdout;
        }
        return {
            pathType: 'wsl',
            wslPath: kubeconfigPath
        };
    }

    if (!kubeconfigPath) {
        kubeconfigPath = process.env['KUBECONFIG'];
    }
    if (!kubeconfigPath) {
        // Fall back on the default kubeconfig value.
        kubeconfigPath = path.join((process.env['HOME'] || process.env['USERPROFILE'] || '.'), ".kube", "config");
    }
    return {
        pathType: 'host',
        hostPath: kubeconfigPath
    };
}

export async function mergeToKubeconfig(newConfigText: string): Promise<void> {
    const kubeconfigPath = getKubeconfigPath();

    if (kubeconfigPath.pathType === 'wsl') {
        vscode.window.showErrorMessage("You are on Windows, but are using WSL-based tools. We can't merge into your WSL kubeconfig. Consider running VS Code in WSL using the Remote Extensions.");
        return;
    }

    const files = getKubeconfigFiles(kubeconfigPath);
    const kcfile = files[0];
    if (!kcfile) {
        vscode.window.showErrorMessage("No kubeconfig path specified.");
        return;
    }
    const kcfileExists = await fs.existsAsync(kcfile);

    // Names in later files count as existing because the primary file shadows them.
    const readFiles = () => Promise.all(files.map(async (file) => await fs.existsAsync(file) ? await fs.readTextFile(file) : ''));
    const contents = await readFiles();
    const configs = contents.map((text) => yaml.load(text) || {}) as Config[];
    const kubeconfig = configs[0];
    const newConfig = yaml.load(newConfigText) as Config;

    if (configs.some((config) => typeof config !== 'object') || !newConfig || typeof newConfig !== 'object') {
        vscode.window.showErrorMessage("Error fetching kubeconfig.");
        return;
    }

    const newClusters = newConfig.clusters || [];
    const newUsers = newConfig.users || [];
    const newContexts = newConfig.contexts || [];

    const newCurrentContext = newContexts.find((c) => c.name === newConfig['current-context']) ?? newContexts[0];

    const existingNames = (field: 'clusters' | 'users' | 'contexts') =>
        new Set(configs.flatMap((config) => (config[field] || []).map((entry) => entry.name)));
    const existingClusterNames = existingNames('clusters');
    const existingUserNames = existingNames('users');
    const existingContextNames = existingNames('contexts');

    const duplicateClusters = newClusters.filter((c) => existingClusterNames.has(c.name));
    const duplicateUsers = newUsers.filter((u) => existingUserNames.has(u.name));
    const duplicateContexts = newContexts.filter((c) => existingContextNames.has(c.name));

    const duplicateNames = [
        ...duplicateClusters.map((c) => `cluster '${c.name}'`),
        ...duplicateUsers.map((u) => `user '${u.name}'`),
        ...duplicateContexts.map((c) => `context '${c.name}'`)
    ];

    let renameWithSuffix = false;
    if (duplicateNames.length) {
        const choice = await vscode.window.showWarningMessage(
            `${duplicateNames.join(', ')} already exist in kubeconfig. What would you like to do?`,
            'Overwrite', 'Keep Both', 'Cancel'
        );

        if (choice === 'Cancel' || !choice) {
            vscode.window.showInformationMessage('Merge cancelled.');
            return;
        }
        // Starts over if a file changed while the prompt was open.
        if ((await readFiles()).some((text, index) => text !== contents[index])) {
            return mergeToKubeconfig(newConfigText);
        }
        renameWithSuffix = choice === 'Keep Both';
    }

    if (renameWithSuffix) {
        const takenClusters = new Set([...existingClusterNames, ...newClusters.map((c) => c.name)]);
        const takenUsers = new Set([...existingUserNames, ...newUsers.map((u) => u.name)]);
        const takenContexts = new Set([...existingContextNames, ...newContexts.map((c) => c.name)]);

        type RenameTarget = [Named, Set<string>];
        const rename = (targets: RenameTarget[], group?: string) => {
            const prefix = group ? ` (${group})` : '';
            let counter = 2;
            let suffix = prefix;
            while (targets.some(([entry, taken]) => taken.has(entry.name + suffix))) {
                suffix = `${prefix} (${counter++})`;
            }
            for (const [entry, taken] of targets) {
                entry.name += suffix;
                taken.add(entry.name);
            }
        };

        const clusterByOriginalName = new Map(newClusters.map((c) => [c.name, c]));
        const userByOriginalName = new Map(newUsers.map((u) => [u.name, u]));
        const handled = new Set<Named>();

        for (const entry of newContexts) {
            const ctx = entry.context;
            const cluster = ctx?.cluster ? clusterByOriginalName.get(ctx.cluster) : undefined;
            const user = ctx?.user ? userByOriginalName.get(ctx.user) : undefined;
            const newCluster = cluster && !handled.has(cluster);
            const newUser = user && !handled.has(user);
            if (existingContextNames.has(entry.name) ||
                (newCluster && existingClusterNames.has(cluster.name)) ||
                (newUser && existingUserNames.has(user.name))) {
                const targets: RenameTarget[] = [[entry, takenContexts]];
                if (newCluster) {
                    targets.push([cluster, takenClusters]);
                }
                if (newUser) {
                    targets.push([user, takenUsers]);
                }
                rename(targets, user?.name.match(/^clusterUser_([^_]+)_/)?.[1]);
            }
            if (ctx && cluster) {
                ctx.cluster = cluster.name;
                handled.add(cluster);
            }
            if (ctx && user) {
                ctx.user = user.name;
                handled.add(user);
            }
        }

        for (const cluster of duplicateClusters) {
            if (!handled.has(cluster)) {
                rename([[cluster, takenClusters]]);
            }
        }

        for (const user of duplicateUsers) {
            if (!handled.has(user)) {
                rename([[user, takenUsers]]);
            }
        }
    }

    const fields = ['clusters', 'users', 'contexts'] as (keyof Omit<Config, "current-context">)[];
    for (const field of fields) {
        const entries = newConfig[field] || [];
        if (entries.length === 0) {
            continue;
        }

        const arr = kubeconfig[field] ??= [];
        for (const newEntry of entries) {
            const existingIndex = arr.findIndex((entry) => entry.name === newEntry.name);
            if (existingIndex >= 0) {
                arr[existingIndex] = newEntry;
            } else {
                arr.push(newEntry);
            }
        }
    }

    if (!kcfileExists && newCurrentContext && !configs.some((config) => config['current-context'])) {
        kubeconfig['current-context'] = newCurrentContext.name;
    }

    const merged = yaml.dump(kubeconfig, { lineWidth: 1000000, noArrayIndent: true });

    if (kcfileExists) {
        const backupFile = kcfile + '.vscode-k8s-tools-backup';
        if (await fs.existsAsync(backupFile)) {
            await fs.unlinkAsync(backupFile);
        }
        await fs.renameAsync(kcfile, backupFile);
    } else {
        await mkdirp(path.dirname(kcfile));
    }
    await fs.writeTextFile(kcfile, merged);

    await refreshExplorer();
    await vscode.window.showInformationMessage(`New configuration merged to ${kcfile}`);
}
