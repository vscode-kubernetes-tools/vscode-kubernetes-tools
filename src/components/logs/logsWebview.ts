import * as vscode from 'vscode';
import { WebPanel } from '../webpanel/webpanel';
import { RunningProcess } from '../../binutilplusplus';
import * as path from 'path';
import { fs } from '../../fs';
import { Container } from '../../kuberesources.objectmodel';
import { Kubectl } from '../../kubectl';
import { getLogsForContainer, LogsDisplayMode } from '../kubectl/logs';
import { isLogViewerFollowEnabled, setLogViewerFollowEnabled, isLogViewerTimestampEnabled, setLogViewerTimestampEnabled, getLogViewerSince, setLogViewerSince, getLogViewerTail, setLogViewerTail, getLogViewerDestination, setLogViewerDestination, isLogViewerWrapEnabled, setLogViewerWrapEnabled, isLogViewerAutorunEnabled, LogsDestination } from '../config/config';

export function renderLogsWebviewHtml(html: string, scripts: { readonly index: string; readonly elements: string; readonly ansi: string }, cspSource: string): string {
    const cspPlaceholder = '${contentSecurityPolicy}';
    if (!html.includes(cspPlaceholder)) {
        throw new Error('The logs webview Content Security Policy placeholder is missing.');
    }
    const contentSecurityPolicy = [
        'connect-src *',
        "default-src 'none'",
        'img-src https:',
        `script-src 'unsafe-eval' 'unsafe-inline' ${cspSource}`,
        `style-src 'unsafe-inline' ${cspSource}`,
    ].join('; ');
    return html
        .replace('index.js', scripts.index)
        .replace('webviewElements.js', scripts.elements)
        .replace('${ansiToHtml}', scripts.ansi)
        .replace(cspPlaceholder, contentSecurityPolicy);
}

export class LogsPanel extends WebPanel {
    public static readonly viewType = 'vscodeKubernetesLogs';
    public static currentPanels = new Map<string, LogsPanel>();
    private static extensionPath: string;
    private static kubectl: Kubectl;
    private namespace: string | undefined;
    private kindName: string;
    private disposed = false;

    public appendContentProcess: RunningProcess | undefined;

    public static createOrShow(content: string, namespace: string | undefined, kindName: string, containers: Container[], kubectl: Kubectl): LogsPanel {
        const fn = (panel: vscode.WebviewPanel, content: string, _resource: string): LogsPanel => {
            return new LogsPanel(panel, content, namespace, kindName, containers);
        };
        LogsPanel.kubectl = kubectl;
        LogsPanel.extensionPath = vscode.extensions.getExtension('ms-kubernetes-tools.vscode-kubernetes-tools')!.extensionPath;
        const localResourceRoot = vscode.Uri.file(path.join(LogsPanel.extensionPath, 'dist', 'logView'));
        return WebPanel.createOrShowInternal<LogsPanel>(content, `${namespace}/${kindName}`, LogsPanel.viewType, "Kubernetes Logs", LogsPanel.currentPanels, [localResourceRoot], fn);
    }

    private constructor(
        panel: vscode.WebviewPanel,
        content: string,
        namespace: string | undefined,
        kindName: string,
        containers: Container[]
    ) {
        super(panel, content, `${namespace}/${kindName}`, LogsPanel.currentPanels);
        this.namespace = namespace;
        this.kindName = kindName;
        this.addActions(panel);
        this.setContainers(containers);
    }

    public addActions(panel: vscode.WebviewPanel) {
        panel.webview.onDidReceiveMessage(async (event)  => {
            switch (event.command) {
                case 'start': {
                    let options;
                    try {
                        options = JSON.parse(event.options);
                        if (!options || typeof options !== 'object' || Array.isArray(options) ||
                            typeof options.follow !== 'boolean') { throw new Error('Invalid options'); }
                    } catch {
                        await vscode.window.showErrorMessage('Invalid Kubernetes log options.');
                        break;
                    }
                    await getLogsForContainer(
                        this,
                        LogsPanel.kubectl,
                        this.namespace,
                        this.kindName,
                        options.container,
                        options.follow ? LogsDisplayMode.Follow : LogsDisplayMode.Show,
                        options.timestamp,
                        options.since === 0 ? '0' : options.since,
                        options.tail,
                        options.destination);
                    break;
                }
                case 'stop': {
                    this.deleteAppendContentProcess();
                    break;
                }
                case 'reset': {
                    this.resetWebviewSettings();
                    break;
                }
                case 'postInitialize': {
                    this.resetWebviewSettings();
                    const isAutorunEnabled = isLogViewerAutorunEnabled();

                    if (isAutorunEnabled) {
                        this.panel.webview.postMessage({
                            command: 'run',
                        });
                    }
                    break;
                }
                case 'saveSettings': {
                    const { follow, timestamp, since, tail, destination, wrap } = event;
                    this.saveLogViewerSettings(follow, timestamp, since, tail, destination, wrap);
                    break;
                }
            }
        });
    }

    private resetWebviewSettings() {
        const logViewerOptions = this.getLogViewerSettings();

        this.panel.webview.postMessage({
            command: 'reset',
            ...logViewerOptions
        });
    }

    private setContainers(containers: Container[]) {
        this.panel.webview.postMessage({
            command: 'init',
            containers: containers,
            colors: this.getColors()
        });
    }

    private getColors() {
        return fs.readFileSync(path.join(LogsPanel.extensionPath, 'log-colors-rules.json'), 'utf8');
    }

    public addContent(content: string) {
        this.panel.webview.postMessage({
            command: 'content',
            text: content,
        });
    }

    public setAppendContentProcess(proc: RunningProcess) {
        this.deleteAppendContentProcess();
        if (this.disposed) {
            proc.terminate();
            return;
        }
        this.appendContentProcess = proc;
    }

    public deleteAppendContentProcess() {
        if (this.appendContentProcess) {
            this.appendContentProcess.terminate();
            this.appendContentProcess = undefined;
        }
    }

    protected update() {
        this.panel.title = `Logs - ${this.resource}`;
        this.panel.webview.html = this.getHtmlForWebview();
    }

    protected dispose() {
        this.disposed = true;
        this.deleteAppendContentProcess();
        super.dispose(LogsPanel.currentPanels);
    }

    private getHtmlForWebview(): string {
        // Local path to main script run in the webview
        const logViewAppRootOnDisk = path.join(LogsPanel.extensionPath, 'dist', 'logView');
        const logIndexJSPathOnDisk = vscode.Uri.file(
            path.join(logViewAppRootOnDisk, 'index.js'),
        );
        const logIndexJSSrc = this.panel.webview.asWebviewUri(logIndexJSPathOnDisk);

        const webviewElementsPath = vscode.Uri.file(
            path.join(logViewAppRootOnDisk, 'webviewElements.js')
        );
        const webviewElementsSrc = this.panel.webview.asWebviewUri(webviewElementsPath);

        const ansiToHtmlElementsPath = vscode.Uri.file(
            path.join(logViewAppRootOnDisk, 'ansiToHtml.js')
        );
        const ansiToHtmlElementsSrc = this.panel.webview.asWebviewUri(ansiToHtmlElementsPath);
        const htmlString: string = fs.readFileSync(path.join(logViewAppRootOnDisk, 'index.html'), 'utf8');
        return renderLogsWebviewHtml(htmlString, {
            index: `${logIndexJSSrc}`,
            elements: `${webviewElementsSrc}`,
            ansi: `${ansiToHtmlElementsSrc}`,
        }, this.panel.webview.cspSource);
    }

    private getLogViewerSettings(): object {
        const follow = isLogViewerFollowEnabled();
        const timestamp = isLogViewerTimestampEnabled();
        const since = getLogViewerSince();
        const tail = getLogViewerTail();
        const destination = getLogViewerDestination();
        const wrap = isLogViewerWrapEnabled();

        return {
            follow,
            timestamp,
            since,
            tail,
            destination,
            wrap
        };
    }

    private saveLogViewerSettings(follow: boolean, timestamp: boolean, since: number, tail: number, destination: LogsDestination, wrap: boolean): void {
        setLogViewerFollowEnabled(follow);
        setLogViewerTimestampEnabled(timestamp);
        setLogViewerSince(since);
        setLogViewerTail(tail);
        setLogViewerDestination(destination);
        setLogViewerWrapEnabled(wrap);

        vscode.window.showInformationMessage('Succesfully saved default log viewer settings.');
    }
}
