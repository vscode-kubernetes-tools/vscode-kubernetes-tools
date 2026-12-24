import { spawn } from 'child_process';
import * as fs from 'fs';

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
        if (mode === 'redirect-exit' || mode === 'pipe-exit') {
            process.stdout.write('target complete\n', () => process.exit(7));
            return;
        }
        if (mode === 'ready-exit') {
            process.stdin.once('data', () => process.exit(7));
            process.stdout.write('Forwarding from 127.0.0.1:9000 -> 80\n');
            return;
        }
        if (mode === 'authenticate' || mode === 'authenticate-exit') {
            process.stderr.write('Please visit this page in your browser: https://login.example.com/authorize\n', () => {
                fs.writeFileSync(authenticationMarker, 'ready');
                if (mode === 'authenticate-exit') { process.exit(0); }
            });
        }
    };
    const helper = spawn(process.execPath, [__filename, marker, 'helper'], {
        env: process.env,
        // Bypass Node's own kill-on-close job, but remain in the outer job.
        detached: process.platform === 'win32',
        windowsHide: true,
        stdio: ['ignore', mode === 'redirect-exit' ? 'ignore' : 'inherit', mode === 'redirect-exit' ? 'ignore' : 'inherit', 'ipc'],
    });
    helper.once('error', (error) => { throw error; });
    helper.once('message', () => { helper.unref(); ready(); });
    setInterval(() => {}, 1000);
}
