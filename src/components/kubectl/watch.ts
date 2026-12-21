import * as kubernetes from '@kubernetes/client-node';
import { loadKubeconfig } from './kubeconfig';

interface Watch {
    readonly request: AbortController;
    readonly id: symbol;
}

export class WatchManager {
    private static mng: WatchManager;
    private readonly watchers: Map<string, Watch> = new Map<string, Watch>();
    private readonly starting = new Map<string, symbol>();

    public static instance() {
        if (!this.mng) {
            this.mng = new WatchManager();
        }

        return this.mng;
    }

    public async addWatch(id: string, apiUri: string, params: any, callback: (phase: string, obj: any) => void, isAllowed: () => boolean): Promise<void> {
        if (!id || !isAllowed() || this.starting.has(id) || this.watchers.has(id)) {
            return;
        }

        const startup = Symbol();
        this.starting.set(id, startup);
        try {
            await this.startWatch(id, apiUri, params ?? {}, callback, startup, isAllowed);
        } finally {
            if (this.starting.get(id) === startup) {
                this.starting.delete(id);
            }
        }
    }

    private async startWatch(id: string, apiUri: string, params: any, callback: (phase: string, obj: any) => void,
        startup: symbol, isAllowed: () => boolean): Promise<void> {
        const canStart = () => isAllowed() && this.starting.get(id) === startup;
        const isCurrent = () => isAllowed() && this.watchers.get(id)?.id === startup;
        const kc = await loadKubeconfig();
        if (!canStart()) {
            return;
        }
        const kcWatch = new kubernetes.Watch(kc);
        const restartWatchOnConnectionError = (err: NodeJS.ErrnoException | null) => {
            if (isCurrent() && (err?.code === 'ECONNRESET' || err?.name === 'ECONNRESET')) {
                this.removeWatch(id);
                this.addWatch(id, apiUri, params, callback, isAllowed);
            }
        };
        const req: AbortController = await kcWatch.watch(apiUri, params, (phase, obj) => {
            if (canStart() || isCurrent()) {
                callback(phase, obj);
            }
        }, restartWatchOnConnectionError);
        if (!canStart()) {
            req.abort();
            return;
        }
        this.watchers.set(id, { request: req, id: startup });
    }

    public removeWatch(id: string) {
        this.starting.delete(id);
        const watcher = this.watchers.get(id);
        this.watchers.delete(id);
        watcher?.request.abort();
    }

    public clear(): void {
        this.starting.clear();
        this.watchers.forEach((_value, id) => this.removeWatch(id));
    }
}
