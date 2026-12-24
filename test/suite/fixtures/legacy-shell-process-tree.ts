import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';

const marker = process.argv[2];
if (!marker) {
    throw new Error('Missing helper marker path.');
}

if (process.argv[3] === 'helper') {
    const groupLeader = Number(process.argv[4]);
    if (!Number.isSafeInteger(groupLeader) || groupLeader <= 0) {
        throw new Error('Invalid process group leader.');
    }
    process.on('SIGTERM', () => {});
    fs.writeFileSync(marker, String(process.pid));
    const emitAfterLeaderExit = () => {
        if (isProcessRunning(groupLeader)) {
            setTimeout(emitAfterLeaderExit, 10);
            return;
        }
        process.stdout.write(Buffer.alloc(20 * 1024 * 1024 + 1, 120));
    };
    emitAfterLeaderExit();
    setInterval(() => {}, 1000);
} else {
    const groupLeader = process.platform === 'win32' ? String(process.ppid) :
        execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
    const helper = spawn(process.execPath, [__filename, marker, 'helper', groupLeader], {
        env: process.env,
        detached: process.platform === 'win32',
        windowsHide: true,
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    helper.once('error', (error) => { throw error; });
    helper.unref();
}

function isProcessRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}
