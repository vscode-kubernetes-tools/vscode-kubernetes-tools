import * as vscode from 'vscode';
import { fs } from '../../fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import * as nativeFs from 'fs';
import { execWslSync, normalizeWslPath } from '../../wsl';
import { refreshExplorer } from '../clusterprovider/common/explorer';
import { getActiveKubeconfig, getUseWsl, suppressKubeconfigNotFound } from '../config/config';
import { expandHomePath, interpolateVariables } from '../../utils/interpolation';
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

export function expandHostKubeconfigPath(rawPath: string, homeDir = os.homedir()): string {
    return rawPath
        .split(path.delimiter)
        .map((segment) => expandHomePath(segment, homeDir))
        .join(path.delimiter);
}

export function toKubeconfigPath(rawPath: string): KubeconfigPath {
    const interpolated = interpolateVariables(rawPath) || '';
    if (getUseWsl()) {
        return {
            pathType: 'wsl',
            wslPath: interpolated
        };
    }
    return {
        pathType: 'host',
        hostPath: expandHostKubeconfigPath(interpolated)
    };
}

export function getKubeconfigFiles(kubeconfigPath: KubeconfigPath): string[] {
    const files = kubeconfigPath.pathType === 'host' ? kubeconfigPath.hostPath : kubeconfigPath.wslPath;
    return files.split(kubeconfigPath.pathType === 'host' ? path.delimiter : ':').filter((file) => file.length > 0);
}

export function getPrimaryKubeconfigFile(kubeconfigPath: KubeconfigPath): string | undefined {
    return getKubeconfigFiles(kubeconfigPath)[0];
}

export function kubeconfigFileExists(pathType: KubeconfigPath['pathType'], filePath: string): boolean {
    if (pathType === 'host') {
        return nativeFs.existsSync(filePath);
    }
    try {
        return execWslSync(['test', '-e', normalizeWslPath(filePath)]).code === 0;
    } catch {
        return false;
    }
}

export function getExistingKubeconfigFiles(kubeconfigPath: KubeconfigPath): string[] {
    return getKubeconfigFiles(kubeconfigPath).filter((file) => kubeconfigFileExists(kubeconfigPath.pathType, file));
}

export function kubeconfigPathsEqual(a: KubeconfigPath, b: KubeconfigPath): boolean {
    if (a.pathType !== b.pathType) {
        return false;
    }
    return a.pathType === 'host'
        ? a.hostPath === (b as HostKubeconfigPath).hostPath
        : a.wslPath === (b as WSLKubeconfigPath).wslPath;
}

export class KubeconfigChangeTracker {
    private lastPath: KubeconfigPath | undefined;

    constructor(private readonly readPath: () => KubeconfigPath = getKubeconfigPath) {}

    public sync(): void {
        this.lastPath = this.tryReadPath();
    }

    public notifyIfChanged(onChange: (nextPath: KubeconfigPath) => void): boolean {
        const nextPath = this.tryReadPath();
        if (!nextPath) {
            return false;
        }
        if (this.lastPath && kubeconfigPathsEqual(this.lastPath, nextPath)) {
            return false;
        }
        this.lastPath = nextPath;
        onChange(nextPath);
        return true;
    }

    private tryReadPath(): KubeconfigPath | undefined {
        try {
            return this.readPath();
        } catch {
            return undefined;
        }
    }
}

export async function validateKubeconfigPath(onAddKubeconfig: () => Promise<void>): Promise<void> {
    const kc = getKubeconfigPath();
    const paths = getKubeconfigFiles(kc);
    const existing = getExistingKubeconfigFiles(kc);
    if (existing.length === 0 && !suppressKubeconfigNotFound()) {
        const missingDisplay = paths.length > 0
            ? paths.join(kc.pathType === 'host' ? path.delimiter : ':')
            : (kc.pathType === 'host' ? kc.hostPath : kc.wslPath);
        const choice = await vscode.window.showWarningMessage(
            `Kubeconfig not found at: ${missingDisplay}. Add a new one?`,
            'Add',
            'Cancel'
        );
        if (choice === 'Add') {
            await onAddKubeconfig();
        }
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
        kubeconfigPath = path.join((process.env['HOME'] || process.env['USERPROFILE'] || os.homedir() || '.'), ".kube", "config");
    }
    return {
        pathType: 'host',
        hostPath: expandHostKubeconfigPath(kubeconfigPath)
    };
}

export async function mergeToKubeconfig(newConfigText: string): Promise<void> {
    const kubeconfigPath = getKubeconfigPath();

    if (kubeconfigPath.pathType === 'wsl') {
        vscode.window.showErrorMessage("You are on Windows, but are using WSL-based tools. We can't merge into your WSL kubeconfig. Consider running VS Code in WSL using the Remote Extensions.");
        return;
    }

    const kcfile = getPrimaryKubeconfigFile(kubeconfigPath);
    if (!kcfile) {
        vscode.window.showErrorMessage("No kubeconfig path specified.");
        return;
    }
    const kcfileExists = await fs.existsAsync(kcfile);

    const kubeconfigText = kcfileExists ? await fs.readTextFile(kcfile) : '';
    const kubeconfig = (yaml.load(kubeconfigText) || {}) as Config;
    const newConfig = yaml.load(newConfigText) as Config;

    if (!kubeconfig || typeof kubeconfig !== 'object' || !newConfig || typeof newConfig !== 'object') {
        vscode.window.showErrorMessage("Error fetching kubeconfig.");
        return;
    }

    const newClusters = newConfig.clusters || [];
    const newUsers = newConfig.users || [];
    const newContexts = newConfig.contexts || [];

    const existingClusterNames = new Set((kubeconfig.clusters || []).map((c) => c.name));
    const existingUserNames = new Set((kubeconfig.users || []).map((u) => u.name));
    const existingContextNames = new Set((kubeconfig.contexts || []).map((c) => c.name));

    const duplicateClusters = newClusters.filter((c) => existingClusterNames.has(c.name));
    const duplicateUsers = newUsers.filter((u) => existingUserNames.has(u.name));
    const duplicateContexts = newContexts.filter((c) => existingContextNames.has(c.name));

    const hasDuplicates = duplicateClusters.length > 0 || duplicateUsers.length > 0 || duplicateContexts.length > 0;

    let renameWithSuffix = false;

    if (hasDuplicates) {
        const duplicateNames = [
            ...duplicateClusters.map((c) => `cluster '${c.name}'`),
            ...duplicateUsers.map((u) => `user '${u.name}'`),
            ...duplicateContexts.map((c) => `context '${c.name}'`)
        ].join(', ');

        const choice = await vscode.window.showWarningMessage(
            `${duplicateNames} already exist in kubeconfig. What would you like to do?`,
            'Overwrite', 'Keep Both', 'Cancel'
        );

        if (choice === 'Cancel' || !choice) {
            vscode.window.showInformationMessage('Merge cancelled.');
            return;
        }
        renameWithSuffix = choice === 'Keep Both';
    }

    const contextRenames = new Map<string, string>();

    if (renameWithSuffix) {
        const takenClusters = new Set(existingClusterNames);
        const takenUsers = new Set(existingUserNames);
        const takenContexts = new Set(existingContextNames);

        const findNextCounter = (baseName: string, taken: Set<string>) => {
            let counter = 2;
            while (taken.has(`${baseName} (${counter})`)) {
                counter++;
            }
            return counter;
        };

        const computeSuffix = (clusterName: string, userName?: string): string => {
            const match = userName?.match(/^clusterUser_([^_]+)_/);
            if (match) {
                const baseSuffix = match[1];
                const candidateName = `${clusterName} (${baseSuffix})`;
                return takenClusters.has(candidateName)
                    ? ` (${baseSuffix}) (${findNextCounter(candidateName, takenClusters)})`
                    : ` (${baseSuffix})`;
            }
            return ` (${findNextCounter(clusterName, takenClusters)})`;
        };

        const clusterByOriginalName = new Map(newClusters.map((c) => [c.name, c]));
        const userByOriginalName = new Map(newUsers.map((u) => [u.name, u]));
        const handledClusters = new Set<Named>();
        const handledUsers = new Set<Named>();

        for (const ctxEntry of newContexts) {
            const cluster = ctxEntry.context?.cluster ? clusterByOriginalName.get(ctxEntry.context.cluster) : undefined;
            const user = ctxEntry.context?.user ? userByOriginalName.get(ctxEntry.context.user) : undefined;
            const collides =
                takenContexts.has(ctxEntry.name) ||
                (cluster ? takenClusters.has(cluster.name) : false) ||
                (user ? takenUsers.has(user.name) : false);

            if (collides) {
                const suffix = cluster
                    ? computeSuffix(cluster.name, user?.name)
                    : ` (${findNextCounter(ctxEntry.name, takenContexts)})`;

                if (cluster && !handledClusters.has(cluster)) {
                    const candidateClusterName = `${cluster.name}${suffix}`;
                    cluster.name = takenClusters.has(candidateClusterName)
                        ? `${cluster.name} (${findNextCounter(cluster.name, takenClusters)})`
                        : candidateClusterName;
                    takenClusters.add(cluster.name);
                    handledClusters.add(cluster);
                }
                if (user && !handledUsers.has(user)) {
                    const candidateUserName = `${user.name}${suffix}`;
                    user.name = takenUsers.has(candidateUserName)
                        ? `${user.name} (${findNextCounter(user.name, takenUsers)})`
                        : candidateUserName;
                    takenUsers.add(user.name);
                    handledUsers.add(user);
                }
                const originalCtxName = ctxEntry.name;
                const candidateCtxName = `${ctxEntry.name}${suffix}`;
                ctxEntry.name = takenContexts.has(candidateCtxName)
                    ? `${ctxEntry.name} (${findNextCounter(ctxEntry.name, takenContexts)})`
                    : candidateCtxName;
                takenContexts.add(ctxEntry.name);
                contextRenames.set(originalCtxName, ctxEntry.name);
            } else {
                takenContexts.add(ctxEntry.name);
                if (cluster) {
                    takenClusters.add(cluster.name);
                    handledClusters.add(cluster);
                }
                if (user) {
                    takenUsers.add(user.name);
                    handledUsers.add(user);
                }
            }

            if (ctxEntry.context) {
                if (cluster) { ctxEntry.context.cluster = cluster.name; }
                if (user) { ctxEntry.context.user = user.name; }
            }
        }

        for (const cluster of newClusters) {
            if (!handledClusters.has(cluster) && takenClusters.has(cluster.name)) {
                cluster.name += ` (${findNextCounter(cluster.name, takenClusters)})`;
            }
            takenClusters.add(cluster.name);
        }

        for (const user of newUsers) {
            if (!handledUsers.has(user) && takenUsers.has(user.name)) {
                user.name += ` (${findNextCounter(user.name, takenUsers)})`;
            }
            takenUsers.add(user.name);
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

    if (!kcfileExists) {
        const rawCurrent = newConfig['current-context'];
        const targetCurrent = rawCurrent
            ? (contextRenames.get(rawCurrent) ?? rawCurrent)
            : newContexts[0]?.name;
        if (targetCurrent) {
            kubeconfig['current-context'] = targetCurrent;
        }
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
