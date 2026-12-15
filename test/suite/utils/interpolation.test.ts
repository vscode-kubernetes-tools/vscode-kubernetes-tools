import * as assert from 'assert';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { expandHomePath, interpolateVariables } from "../../../src/utils/interpolation";

suite("Interpolate Vscode variables", () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test("return empty string if trying to interpolate empty string", () => {
        const result = interpolateVariables("");
        assert.strictEqual(result, "");
    });

    test("return undefined value if trying to interpolate an undefined value", () => {
        const result = interpolateVariables(undefined);
        assert.strictEqual(result, undefined);
    });

    test("replace userHome variable with provided home dir value", () => {
        const result = interpolateVariables("${userHome}/folder", false, "/custom/home");
        assert.strictEqual(result, "/custom/home/folder");
    });

    test("replace workspaceFolder variable with actual workspaceFolder path", () => {
        const workspaceFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.parse("workspace_path"),
            name: '',
            index: 0
        };
        sandbox.stub(vscode.workspace, "workspaceFolders").value([workspaceFolder]);
        const result = interpolateVariables("${workspaceFolder}/file");
        assert.ok(result && result.includes("workspace_path/file"));
    });

    test("replace env variables and default missing ones to empty string", () => {
        const previous = process.env['VSCODE_K8S_TEST_VAR'];
        process.env['VSCODE_K8S_TEST_VAR'] = 'env-value';
        try {
            assert.strictEqual(interpolateVariables("${env:VSCODE_K8S_TEST_VAR}/config"), "env-value/config");
            assert.strictEqual(interpolateVariables("${env:VSCODE_K8S_MISSING_VAR}/config"), "/config");
        } finally {
            if (previous === undefined) {
                delete process.env['VSCODE_K8S_TEST_VAR'];
            } else {
                process.env['VSCODE_K8S_TEST_VAR'] = previous;
            }
        }
    });

    test("replace config variables using VS Code configuration", () => {
        const getStub = sandbox.stub().withArgs('custom.kubeDir', '').returns('/etc/kube');
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({ get: getStub } as unknown as vscode.WorkspaceConfiguration);
        assert.strictEqual(interpolateVariables("${config:custom.kubeDir}/config"), "/etc/kube/config");
    });

    test("expandHomePath expands leading tilde forms without altering other paths", () => {
        assert.strictEqual(expandHomePath("", "/home/alice", false), "");
        assert.strictEqual(expandHomePath("~", "/home/alice", false), "/home/alice");
        assert.strictEqual(expandHomePath("~/.kube/config", "/home/alice", false), path.join("/home/alice", ".kube/config"));
        assert.strictEqual(expandHomePath("~\\.kube\\config", "C:\\Users\\alice", true), path.join("C:\\Users\\alice", ".kube\\config"));
        assert.strictEqual(expandHomePath("~\\.kube\\config", "/home/alice", false), "~\\.kube\\config");
        assert.strictEqual(expandHomePath("~bob/.kube/config", "/home/alice", false), "~bob/.kube/config");
        assert.strictEqual(expandHomePath("/etc/kube/config", "/home/alice", false), "/etc/kube/config");
    });
});