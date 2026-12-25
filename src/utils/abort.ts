// Cancel only this waiter. Shared work keeps its own lifetime and rejection handler.
export function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) { return operation; }
    return new Promise<T>((resolve, reject) => {
        const abort = () => {
            signal.removeEventListener('abort', abort);
            reject(new Error('Command cancelled.'));
        };
        signal.addEventListener('abort', abort, { once: true });
        operation.then((value) => {
            signal.removeEventListener('abort', abort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', abort);
            reject(error);
        });
        if (signal.aborted) { abort(); }
    });
}
