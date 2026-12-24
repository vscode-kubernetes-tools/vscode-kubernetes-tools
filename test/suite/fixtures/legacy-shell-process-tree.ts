import { spawn } from 'child_process';
import * as fs from 'fs';

const marker = process.argv[2];
if (!marker) {
    throw new Error('Missing helper marker path.');
}

if (process.argv[3] === 'helper') {
    process.on('SIGTERM', () => {});
    fs.writeFileSync(marker, String(process.pid));
    process.send?.('ready');
    process.disconnect?.();
    const deadline = Date.now() + 8000;
    const emitAfterRelease = () => {
        if (!fs.existsSync(marker + '.release')) {
            if (Date.now() >= deadline) {
                process.stderr.write('Timed out waiting for output hand-off.\n');
                process.exit(2);
            }
            setTimeout(emitAfterRelease, 10);
            return;
        }
        process.stdout.write(Buffer.alloc(20 * 1024 * 1024 + 1, 120));
    };
    emitAfterRelease();
    setInterval(() => {}, 1000);
} else {
    fs.writeFileSync(marker + '.parent', String(process.pid));
    const helper = spawn(process.execPath, [__filename, marker, 'helper'], {
        env: process.env,
        detached: process.platform === 'win32',
        windowsHide: true,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    helper.once('error', (error) => { throw error; });
    const timer = setTimeout(() => process.exit(2), 8000);
    helper.once('message', () => { clearTimeout(timer); helper.unref(); process.exit(0); });
}
