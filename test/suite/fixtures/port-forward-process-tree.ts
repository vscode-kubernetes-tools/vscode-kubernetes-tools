import { spawn } from 'child_process';
import * as fs from 'fs';
import { startWindowsHelper } from './windows-helper';

const helperMode = process.argv[3] === 'helper';
const marker = helperMode ? process.argv[2] : process.env.VSCODE_KUBERNETES_TEST_HELPER_MARKER || process.argv[2];
const mode = helperMode ? 'helper' : process.env.VSCODE_KUBERNETES_TEST_TREE_MODE || process.argv[3];
const authenticationMarker = process.env.VSCODE_KUBERNETES_TEST_AUTH_MARKER || process.argv[4];
if (helperMode) {
    process.on('SIGTERM', () => {});
    fs.writeFileSync(marker, String(process.pid));
    process.send?.('ready');
    process.disconnect?.();
    setInterval(() => {}, 1000);
} else {
    const leaderMarker = process.env.VSCODE_KUBERNETES_TEST_LEADER_MARKER;
    if (leaderMarker) {
        fs.writeFileSync(leaderMarker, String(process.pid));
    }
    const ready = () => {
        if (mode === 'exit') {
            process.exit(0);
        }
        if (mode === 'redirect-exit') {
            process.stdout.write('target complete\n', () => process.exit(7));
            return;
        }
        if (mode === 'authenticate' || mode === 'authenticate-exit') {
            process.stderr.write('Please visit this page in your browser: https://login.example.com/authorize\n', () => {
                fs.writeFileSync(authenticationMarker, 'ready');
                if (mode === 'authenticate-exit') { process.exit(0); }
            });
        }
    };
    if (process.platform === 'win32') {
        if (mode === 'redirect-exit') { process.env.TEST_HELPER_REDIRECT = '1'; }
        startWindowsHelper([__filename, marker, 'helper']);
        const wait = () => fs.existsSync(marker) ? ready() : setTimeout(wait, 10);
        wait();
    } else {
        const helper = spawn(process.execPath, [__filename, marker, 'helper'], {
            env: process.env,
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        helper.once('message', ready);
    }
    setInterval(() => {}, 1000);
}
