import * as vscode from 'vscode';
import { Host } from '../../host';
import { Shell, Platform } from '../../shell';
import { Dictionary } from '../../utils/dictionary';
import { getCacheExpirationDate } from '../clusterprovider/common/cacheinfo';
import { interpolateVariables } from '../../utils/interpolation';

const EXTENSION_CONFIG_KEY = "vs-kubernetes";
const KUBECONFIG_PATH_KEY = "vs-kubernetes.kubeconfig";
const KNOWN_KUBECONFIGS_KEY = "vs-kubernetes.knownKubeconfigs";
const KUBECTL_VERSIONING_KEY = "vs-kubernetes.kubectlVersioning";
const RESOURCES_TO_WATCH_KEY = "vs-kubernetes.resources-to-watch";

export enum KubectlVersioning {
    UserProvided = 1,
    Infer = 2,
}

export enum LogsDestination {
    Webview = 'Webview',
    Terminal = 'Terminal',
}

export async function addPathToConfig(configKey: string, value: string): Promise<void> {
    await setConfigValue(configKey, value);
}

export function setConfigValue(configKey: string, value: unknown): Promise<void> {
    return atAllConfigScopes(configKey, () => value);
}

async function atAllConfigScopes(key: string, update: (current: unknown) => unknown): Promise<void> {
    const settings = vscode.workspace.getConfiguration();
    const config = settings.inspect<Record<string, unknown>>(EXTENSION_CONFIG_KEY);
    for (const [target, values] of [
        [vscode.ConfigurationTarget.Global, config?.globalValue],
        [vscode.ConfigurationTarget.Workspace, config?.workspaceValue],
        [vscode.ConfigurationTarget.WorkspaceFolder, config?.workspaceFolderValue],
    ] as const) {
        if (target !== vscode.ConfigurationTarget.Global && !Object.prototype.hasOwnProperty.call(values ?? {}, key)) {
            continue;
        }
        const current = values?.[key];
        const next = update(current);
        if (next !== current) {
            await settings.update(EXTENSION_CONFIG_KEY, { ...values, [key]: next }, target);
        }
    }
}

// Functions for working with the list of known kubeconfigs

export interface KnownKubeconfig {
    readonly label: string;
    readonly entry: string;
}

// Returns each configured entry with its resolved path as the label.
export function getKnownKubeconfigs(): KnownKubeconfig[] {
    const entries: string[] = vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[KNOWN_KUBECONFIGS_KEY] || [];
    return entries.map((entry) => ({ label: interpolateVariables(entry) || '', entry }));
}

export function addKnownKubeconfig(kubeconfigPath: string): Promise<void> {
    return atAllConfigScopes(KNOWN_KUBECONFIGS_KEY, (current) => [...((current || []) as string[]), kubeconfigPath]);
}

export function removeKnownKubeconfig(entry: string): Promise<void> {
    return atAllConfigScopes(KNOWN_KUBECONFIGS_KEY, (current) => {
        const entries = (current || []) as string[];
        return entries.includes(entry) ? entries.filter((e) => e !== entry) : current;
    });
}

// Functions for working with the active kubeconfig setting

export async function setActiveKubeconfig(kubeconfig: string): Promise<void> {
    await addPathToConfig(KUBECONFIG_PATH_KEY, kubeconfig);
}

export function getActiveKubeconfig(): string | undefined {
    return interpolateVariables(vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[KUBECONFIG_PATH_KEY]);
}

// Functions for working with tool paths

export function getToolPath(_host: Host, shell: Shell, tool: string): string | undefined {
    const os = shell.platform();

    const config = vscode.workspace.getConfiguration();

    const baseBackCompatKey = toolPathBackCompatBaseKey(tool);
    const osBackCompatKey = osBackCompatOverrideKey(os, baseBackCompatKey);
    const backCompatSettings = config.inspect<Dictionary<any>>(EXTENSION_CONFIG_KEY) || Dictionary.of<any>();
    const wsFolderValues = backCompatSettings.workspaceFolderValue || {};
    const wsValues = backCompatSettings.workspaceValue || {};
    const userValues = backCompatSettings.globalValue || {};
    const defaultValues = backCompatSettings.defaultValue || {};

    const localBackCompatSetting =
        wsFolderValues[osBackCompatKey] ||
        wsFolderValues[baseBackCompatKey] ||
        wsValues[osBackCompatKey] ||
        wsValues[baseBackCompatKey];

    if (localBackCompatSetting) {
        console.warn(`Ignoring workspace-level setting ${baseBackCompatKey}; paths are not allowed at workspace level`);
    }

    const globalBackCompatSetting =
        userValues[osBackCompatKey] ||
        userValues[baseBackCompatKey] ||
        defaultValues[osBackCompatKey] ||
        defaultValues[baseBackCompatKey];

    const baseKey = toolPathNewBaseKey(tool);
    const osKey = osOverrideKey(os, baseKey);
    const topLevelToolPath =
        userValues[osKey] ||
        defaultValues[osKey] ||
        config.get(osKey) ||
        userValues[baseKey] ||
        defaultValues[baseKey] ||
        config.get(baseKey);

    return interpolateVariables(topLevelToolPath || globalBackCompatSetting);
}

export function toolPathOSKey(os: Platform, tool: string): string {
    const baseKey = toolPathNewBaseKey(tool);
    const osSpecificKey = osOverrideKey(os, baseKey);
    return osSpecificKey;
}

function toolPathBackCompatBaseKey(tool: string): string {
    return `vs-kubernetes.${tool}-path`;
}

function toolPathNewBaseKey(tool: string): string {
    return `vscode-kubernetes.${tool}-path`;
}

function osBackCompatOverrideKey(os: Platform, baseKey: string): string {
    const osKey = osKeyString(os);
    return osKey ? `${baseKey}.${osKey}` : baseKey;
}

function osOverrideKey(os: Platform, baseKey: string): string {
    const osKey = osKeyString(os);
    return osKey ? `${baseKey}-${osKey}` : baseKey;  // The 'else' clause should never happen so don't worry that this would result in double-checking a missing base key
}

function osKeyString(os: Platform): string | null {
    switch (os) {
        case Platform.Windows: return 'windows';
        case Platform.MacOS: return 'mac';
        case Platform.Linux: return 'linux';
        default: return null;
    }
}

export function getKubectlVersioning(): KubectlVersioning {
    const configValue = vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[KUBECTL_VERSIONING_KEY];
    if (configValue === "infer") {
        return KubectlVersioning.Infer;
    }
    return KubectlVersioning.UserProvided;
}

// Auto cleanup on debug terminate

const AUTO_CLEANUP_DEBUG_KEY = "vs-kubernetes.autoCleanupOnDebugTerminate";

export function getAutoCompleteOnDebugTerminate(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[AUTO_CLEANUP_DEBUG_KEY];
}

export async function setAlwaysCleanUp(): Promise<void> {
    await setConfigValue(AUTO_CLEANUP_DEBUG_KEY, true);
}

// Use WSL on Windows

const USE_WSL_KEY = "use-wsl";

export function getUseWsl(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[USE_WSL_KEY];
}

// minikube check upgrade
const MK_CHECK_UPGRADE_KEY = 'checkForMinikubeUpgrade';

export function getCheckForMinikubeUpgrade(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[MK_CHECK_UPGRADE_KEY];
}

// Other bits and bobs

export function getOutputFormat(): string {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.outputFormat'];
}

export function getConfiguredNamespace(): string | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.namespace'];
}

export function affectsUs(change: vscode.ConfigurationChangeEvent) {
    return change.affectsConfiguration(EXTENSION_CONFIG_KEY);
}

export function getDisableLint(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['disable-lint'] === 'true';
}

export function getDisabledLinters(): string[] {
    const config = vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY);
    return config['disable-linters'] as string[] || [];
}

// nodejs debugger attach  options

// if true will try to automatically get the root location of the source code in the container
export function getNodejsAutoDetectRemoteRoot(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.nodejs-autodetect-remote-root'];
}
// user specified root location of the source code in the container
export function getNodejsRemoteRoot(): string | undefined {
    return interpolateVariables(vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.nodejs-remote-root']);
}
// remote debugging port for nodejs. Usually 9229
export function getNodejsDebugPort(): number | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.nodejs-debug-port'];
}

// container image build tool
const IMAGE_BUILD_TOOL = "imageBuildTool";

export function getImageBuildTool(): string {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[IMAGE_BUILD_TOOL];
}

// if true will try to automatically get the root location of the source code in the container
export function getPythonAutoDetectRemoteRoot(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.python-autodetect-remote-root'];
}

// user specified root location of the source code in the container
export function getPythonRemoteRoot(): string | undefined {
    return interpolateVariables(vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.python-remote-root']);
}

// remote debugging port for Python. Usually 5678
export function getPythonDebugPort(): number | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.python-debug-port'];
}

// remote debugging path to dotnet debugger (vsdbg)
export function getDotnetVsdbgPath(): string | undefined {
    return interpolateVariables(vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.dotnet-vsdbg-path']);
}

// remote debugging sourceFileMap for dotnet. An entry "sourceFileMap": {"<vs-kubernetes.dotnet-source-file-map>":"$workspaceFolder"} will be added to the debug configuration
export function getDotnetDebugSourceFileMap(): string | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.dotnet-source-file-map'];
}

// remote debugging justMyCode for dotnet, python. An entry "justMyCode": {"<vs-kubernetes.debug-just-my-code>": true/false} will be added to the debug configuration
export function getDebugJustMyCode(): boolean | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.debug-just-my-code'];
}

// Functions for working with the list of resources to be watched

export function getResourcesToBeWatched(): string[] {
    const krwConfig = vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)[RESOURCES_TO_WATCH_KEY];
    if (!krwConfig || !krwConfig.length) {
        return [];
    }
    return krwConfig as string[];
}

// if true will enable the flag to run kubectl commands using kubectl installed by snap
export function getEnableSnapFlag(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.enable-snap-flag'];
}

// if true will disable displaying the context from the status bar
export function isContextStatusBarDisabled(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.disable-context-info-status-bar'];
}

// if true will disable displaying the namespace from the status bar
export function isNamespaceStatusBarDisabled(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.disable-namespace-info-status-bar'];
}

// gets the local tunnel debug provider defined in settings to use
export function getLocalTunnelDebugProvider(): string | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.local-tunnel-debug-provider'];
}

// if true will enable a minimal workflow when selecting resources
export function isMinimalWorkflow(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.enable-minimal-workflow'];
}

export function suppressKubectlNotFound(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.suppress-kubectl-not-found-alerts'];
}

export function suppressHelmNotFound(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.suppress-helm-not-found-alerts'];
}

export function setSuppressHelmNotFound(suppress:boolean):void{
    setConfigValue('vs-kubernetes.suppress-helm-not-found-alerts', suppress);
}

export function suppressKubeconfigNotFound(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.suppress-kubeconfig-not-found-alerts'];
}

export function setSuppressKubeconfigNotFound(suppress:boolean):void{
    setConfigValue('vs-kubernetes.suppress-kubeconfig-not-found-alerts', suppress);
}

export function ignoreK8sRecommendations(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.ignore-recommendations'];
}

export function getCRDCodeCompletionState(): string | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.crd-code-completion'];
}

export function setCRDCodeCompletion(enable: boolean): void {
    const value = (enable) ? 'enabled' : 'disabled';
    setConfigValue('vs-kubernetes.crd-code-completion', value);
}

export function supressOutput(): boolean {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.supress-output'];
}

export function getMinikubeShowInfoState(): string | undefined {
    return vscode.workspace.getConfiguration(EXTENSION_CONFIG_KEY)['vs-kubernetes.minikube-show-information-expiration'];
}

export function setMinikubeShowInfo(selectedoption: string): void {
    const storedValue = getCacheExpirationDate(selectedoption);
    setConfigValue('vs-kubernetes.minikube-show-information-expiration', storedValue);
}

export function isLogViewerFollowEnabled(): boolean {
    return vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').get('follow', false);
}

export function setLogViewerFollowEnabled(follow: boolean) {
    vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').update('follow', follow, true);
}

export function isLogViewerTimestampEnabled(): boolean {
    return vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').get('timestamp', false);
}

export function setLogViewerTimestampEnabled(timestamp: boolean) {
    vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').update('timestamp', timestamp, true);
}

export function getLogViewerSince(): number {
    return vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').get('since', -1);
}

export function setLogViewerSince(since: number) {
    vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').update('since', since, true);
}

export function getLogViewerTail(): number {
    return vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').get('tail', -1);
}

export function setLogViewerTail(tail: number) {
    vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').update('tail', tail, true);
}

export function getLogViewerDestination(): LogsDestination {
    return vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').get('destination', LogsDestination.Webview);
}

export function setLogViewerDestination(destination: LogsDestination) {
    vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').update('destination', destination, true);
}

export function isLogViewerWrapEnabled(): boolean {
    return vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').get('wrap', false);
}

export function setLogViewerWrapEnabled(wrap: boolean) {
    vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').update('wrap', wrap, true);
}

export function isLogViewerAutorunEnabled(): boolean {
    return vscode.workspace.getConfiguration('vscode-kubernetes.log-viewer').get('autorun', false);
}
