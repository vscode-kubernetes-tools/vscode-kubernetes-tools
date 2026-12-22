import { spawn } from 'child_process';
import * as fs from 'fs';

const marker = process.argv[2];
if (process.argv[3] === 'helper') {
    process.on('SIGTERM', () => {});
    fs.writeFileSync(marker, String(process.pid));
    process.send?.('ready');
    process.disconnect?.();
    setInterval(() => {}, 1000);
} else {
    const helper = spawn(process.execPath, [__filename, marker, 'helper'], {
        env: process.env,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    helper.once('message', () => {
        if (process.argv[3] === 'exit') {
            process.exit(0);
        }
    });
    setInterval(() => {}, 1000);
}
