import * as kubernetes from '@kubernetes/client-node';
import { loadKubeconfig } from './kubeconfig';

interface Watch {
    request?: AbortController;
}

export class WatchManager {
    private static mng: WatchManager;
    private readonly watchers = new Map<string, Watch | undefined>();

    public static instance() {
        if (!this.mng) {
            this.mng = new WatchManager();
        }

        return this.mng;
    }

    public async addWatch(id: string, getApiUri: () => Promise<string | undefined>, callback: (phase: string, obj: any) => void): Promise<void> {
        if (!id || this.watchers.get(id)) {
            return;
        }
        const watch: Watch = {};
        this.watchers.set(id, watch);
        const isCurrent = () => this.watchers.get(id) === watch;
        try {
            const apiUri = await getApiUri();
            if (!isCurrent()) {
                return;
            }
            if (!apiUri) {
                throw new Error('API URI is not valid.');
            }
            const kc = await loadKubeconfig();
            if (!isCurrent()) {
                return;
            }
            watch.request = await new kubernetes.Watch(kc).watch(apiUri, {}, (phase, obj) => {
                if (isCurrent()) {
                    callback(phase, obj);
                }
            }, (err) => {
                if (!isCurrent()) {
                    return;
                }
                this.removeWatch(id);
                if (err?.name === 'ECONNRESET') {
                    void this.addWatch(id, getApiUri, callback);
                } else if (err) {
                    console.warn(`Watch ${id} failed: ${err}`);
                }
            });
            if (!isCurrent()) {
                watch.request.abort();
            }
        } catch (error) {
            if (isCurrent()) {
                this.removeWatch(id);
                console.warn(`Watch ${id} failed: ${error}`);
            }
        }
    }

    public removeWatch(id: string) {
        const watcher = this.watchers.get(id);
        if (watcher) {
            this.watchers.set(id, undefined);
            watcher.request?.abort();
        }
    }

    public clear() {
        for (const id of this.watchers.keys()) {
            this.removeWatch(id);
        }
        this.watchers.clear();
    }

    public existsWatch(id: string) {
        return id && this.watchers.has(id);
    }
}
