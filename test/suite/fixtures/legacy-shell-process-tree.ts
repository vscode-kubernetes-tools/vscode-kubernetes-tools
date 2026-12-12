import { spawn } from 'child_process';
import * as fs from 'fs';

const marker = process.argv[2];
if (!marker) {
    throw new Error('Missing helper marker path.');
}

if (process.argv[3] === 'helper') {
    process.on('SIGTERM', () => {});
    fs.writeFileSync(marker, String(process.pid));
    setInterval(() => {}, 1000);
} else {
    const helper = spawn(process.execPath, [__filename, marker, 'helper'], { env: process.env, stdio: 'ignore' });
    helper.unref();
    const emitOutput = () => {
        if (!fs.existsSync(marker)) {
            setTimeout(emitOutput, 10);
            return;
        }
        process.stdout.write(Buffer.alloc(20 * 1024 * 1024 + 1, 120));
    };
    emitOutput();
    setInterval(() => {}, 1000);
}
