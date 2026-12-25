import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ESLint } from 'eslint';

const workspaceRoot = path.resolve(__dirname, '../../..');

const unsafeTypeScript = [
    'class Options { get shell() { return "/bin/sh"; } } void Options;',
    'declare const enabled: boolean; class Options { get shell() { return enabled; } } void Options;',
    'class Options { get shell() { if (true) { return true; } return false; } } void Options;',
    'abstract class Options { abstract get shell(): boolean; } void Options;',
    'class Options { shell = "/bin/sh"; } void Options;',
    'declare function enabled(): boolean; class Options { shell = enabled(); } void Options;',
    'class Options { constructor(public shell: string = "/bin/sh") {} } void Options;',
    'class Options { constructor(public shell: boolean) {} } new Options(true);',
    'class Options { constructor(public shell: boolean = false) {} } new Options(true);',
    'class Options { constructor(public shell = false) {} } new Options(true);',
    'class Options { constructor(public shell: unknown) {} } new Options(true);',
    'class Options { constructor(public shell: boolean | string = false) {} } new Options("/bin/sh");',
    'interface Shell { value: boolean; } class Options { constructor(public shell: Shell) {} } void Options;',
    'import type { Shell } from "./shell"; class Options { constructor(public shell: Shell = true as unknown as Shell) {} } void Options;',
    'class Options { shell: boolean; constructor() { this.shell = true; } } void Options;',
    'class Options { shell: boolean; constructor(enabled: boolean) { this["shell"] = enabled; } } void Options;',
    'class Options { shell: string; constructor() { this.shell = "/bin/sh"; } } void Options;',
    'class Options { shell: boolean; constructor() { [this.shell] = [true]; } } void Options;',
    'class Options { shell: boolean; constructor() { this.shell ||= false; } } void Options;',
    'import type { Shell } from "./shell"; class Options { shell: Shell; constructor() { const forged = true as unknown as Shell; this.shell = forged; } } void Options;',
    'const shell = true; const options = { shell }; void options;',
    'const shell = true; const options = { ["shell"]: shell }; void options;',
    'const options = { [`shell`]: true }; void options;',
    'const key = "shell" as const; const options = { [key]: true }; void options;',
    'const options = { ["sh" + "ell"]: true }; void options;',
    'class Options { shell = true; } void Options;',
    'const enabled = true; class Options { shell = enabled; } void Options;',
    'class Options { shell = true as const; } void Options;',
    'class Options { accessor shell = true; } void Options;',
    'class Options { constructor(public shell: boolean = true) {} } void Options;',
    'class Options { get shell(): boolean { return true; } } void Options;',
    'const key = "shell" as const; const options: Record<string, unknown> = {}; options[key] = true;',
    'const options: Record<string, unknown> = {}; options["sh" + "ell"] = true;',
    'const options: Record<string, unknown> = {}; options.shell ||= false;',
    'const options: Record<string, unknown> = {}; [options.shell] = [true];',
    'const options: Record<string, unknown> = {}; ({ enabled: options.shell } = { enabled: true });',
    'const options: Record<string, unknown> = {}; options.shell! = true;',
    'const options: Record<string, unknown> = {}; (options.shell as boolean) = true;',
    'const options: Record<string, unknown> = {}; for (options.shell of [true]) {}',
    'const options: Record<string, unknown> = {}; for (options.shell in { bash: 1 }) {}',
    'class Options { get shell(): boolean { void 0; return true; } } void Options;',
    'import type { Shell } from "./shell"; const shell = true as unknown as Shell; const options = { shell }; void options;',
    'import type { Shell } from "./shell"; const shell = (true as unknown as Shell)!; const options = { shell }; void options;',
    'import type { Shell } from "./shell"; const forged = true as unknown as Shell; const shell: Shell = forged; const options = { shell }; void options;',
    'import type { Shell } from "./shell"; function create(shell: Shell = true as unknown as Shell) { return { shell }; } void create;',
];

const safeTypeScript = [
    "import type { Shell } from './shell';",
    'function createContexts(shell: Shell) {',
    '    return [{ shell }, { ["shell"]: shell }];',
    '}',
    'const disabled = { shell: false as const };',
    'declare const source: { shell: boolean };',
    'const { shell: ignored } = source;',
    'void createContexts;',
    'void disabled;',
    'void ignored;',
    'class DisabledOptions { shell: boolean; constructor() { this.shell = false; } }',
    'class Context { shell: Shell; constructor(shell: Shell) { this.shell = shell; } }',
    'void DisabledOptions;',
    'void Context;',
    'class ServiceContext { constructor(private readonly shell: Shell) {} }',
    'class FalseOptions { constructor(public shell: false = false) {} }',
    'class RequiredFalseOptions { constructor(public shell: false) {} }',
    'class DisabledField { shell = false; }',
    'void ServiceContext; void FalseOptions; void RequiredFalseOptions; void DisabledField;',
    'class SafeGetter { get shell() { return false; } } void SafeGetter;',
].join('\n');

const unsafeJavaScript = [
    'class Options { get shell() { return "/bin/sh"; } } void Options;',
    'class Options { get shell() { return process.env.SHELL; } } void Options;',
    'class Options { get shell() { if (true) { return true; } return false; } } void Options;',
    'class Options { shell = "/bin/sh"; } void Options;',
    'class Options { shell = Boolean(process.env.ENABLE_SHELL); } void Options;',
    'class Options { constructor() { this.shell = true; } } void Options;',
    'class Options { constructor(enabled) { this["shell"] = enabled; } } void Options;',
    'class Options { constructor() { this.shell = "/bin/sh"; } } void Options;',
    'class Options { constructor() { [this.shell] = [true]; } } void Options;',
    'const shell = true; const options = { shell }; void options;',
    'const options = { [`shell`]: true }; void options;',
    'const key = "shell"; const options = { [key]: true }; void options;',
    'const options = { ["sh" + "ell"]: true }; void options;',
    'class Options { shell = true; } void Options;',
    'const enabled = true; class Options { shell = enabled; } void Options;',
    'const key = "shell"; const options = {}; options[key] = true;',
    'const options = {}; options["sh" + "ell"] = true;',
    'const options = {}; options.shell ||= false;',
    'const options = {}; [options.shell] = [true];',
    'const options = {}; ({ enabled: options.shell } = { enabled: true });',
    'const options = {}; for (options.shell of [true]) {}',
    'const options = {}; for (options.shell in { bash: 1 }) {}',
    'class Options { get shell() { void 0; return true; } } void Options;',
];

suite('ESLint command guardrails', () => {
    let unsafeTypeScriptResults: ESLint.LintResult['messages'][];
    let safeTypeScriptMessages: ESLint.LintResult['messages'];
    let unsafeJavaScriptResults: ESLint.LintResult['messages'][];

    suiteSetup(async function () {
        this.timeout(20000);
        const result = await lintAll();
        unsafeTypeScriptResults = result.unsafeTypeScriptResults;
        safeTypeScriptMessages = result.safeTypeScriptMessages;
        unsafeJavaScriptResults = result.unsafeJavaScriptResults;
    });

    test('rejects boolean shell option aliases', () => {
        for (const messages of unsafeTypeScriptResults) {
            assert.ok(messages.some((message) => message.ruleId === 'command-guardrails/no-unverified-shell-option'), JSON.stringify(messages));
        }
    });

    test('allows verified Shell service fields and literal false', () => {
        assert.ok(!safeTypeScriptMessages.some((message) => message.ruleId === 'command-guardrails/no-unverified-shell-option'), JSON.stringify(safeTypeScriptMessages));
        assert.ok(!safeTypeScriptMessages.some((message) => message.fatal), JSON.stringify(safeTypeScriptMessages));
    });

    test('rejects JavaScript shell aliases', () => {
        for (const messages of unsafeJavaScriptResults) {
            assert.ok(messages.some((message) => message.ruleId === 'command-guardrails/no-unverified-shell-option'));
        }
    });

    test('rejects computed terminal methods and module.require references in TypeScript and JavaScript', async function () {
        // The first lintText probe builds a typed watch program on CI runners.
        this.timeout(30000);
        const eslint = lintTextEngine();
        for (const extension of ['ts', 'js']) {
            for (const source of [
                'terminal[`sendText`](command);',
                'const method = "sendText"; terminal[method](command);',
                'terminal["send" + "Text"](command);',
                'const send = terminal.sendText; void send;',
                'module.require("node:child_process").exec(command);',
                'module["require"]("shelljs");',
                'module[`require`](name);',
                'const method = "require"; module[method](name);',
                'const load = module.require; load("child_process");',
                'const { sendText: send } = terminal; send.call(terminal, command);',
                'const { ["send" + "Text"]: send } = terminal;',
                'const { require: load } = module; load.call(module, "child_process");',
                '({ require: load } = module);',
                'process.mainModule.require("child_process");',
                'const { createRequire: load } = modules;',
                'modules.createRequire(__filename)("child_process");',
                'const load = require; load("node:child_process");',
                'const load = require.bind(null); load("child_process");',
                'function capture() { return require; }',
                'process.getBuiltinModule("child_process").exec(command);',
                'process["getBuiltinModule"]("node:child_process").exec(command);',
                'const method = "getBuiltinModule"; process[method](name);',
                'const { getBuiltinModule: load } = process; load("child_process");',
                'const load = process.getBuiltinModule; load("child_process");',
                'Reflect.get(module, "require")("child_process").exec(command);',
                'Reflect["get"](process, "binding")("spawn_sync");',
                'const key = "sendText"; Reflect.get(terminal, key)(command);',
                'Object.getOwnPropertyDescriptor(process, "_linkedBinding").value(name);',
                'const read = Reflect.get; read(module, "require");',
                'const { get: read } = Reflect; read(module, "require");',
                'Reflect.get(module, unknownKey);',
                ...['binding', '_linkedBinding'].flatMap((loader) => [
                    `process.${loader}("spawn_sync");`,
                    `process["${loader}"]("spawn_sync");`,
                    `process[\`${loader}\`](name);`,
                    `const method = "${loader}"; process[method](name);`,
                    `const { ${loader}: load } = process; load(name);`,
                    `const { ["${loader}"]: load } = process; load(name);`,
                    `const load = process.${loader}; load(name);`,
                ]),
            ]) {
                const [result] = await eslint.lintText(source, { filePath: path.join(workspaceRoot, `src/shell.${extension}`) });
                assert.ok(result.messages.some((message) => message.ruleId === 'command-guardrails/no-command-member-bypass'), `${source}: ${JSON.stringify(result.messages)}`);
            }
            const [safe] = await eslint.lintText('terminal.show(); module.exports = {};', { filePath: path.join(workspaceRoot, `src/shell.${extension}`) });
            assert.strictEqual(safe.errorCount, 0, JSON.stringify(safe.messages));
        }
    });

    test('restricts imports inside both approved process boundaries', async () => {
        const eslint = lintTextEngine();
        for (const file of ['src/process.ts', 'src/api/implementation/legacy-shell.ts']) {
            for (const source of [
                'import { exec } from "child_process";',
                'import { execSync as run } from "node:child_process";',
                'import cp from "child_process";',
                'import * as cp from "node:child_process";',
                'import shelljs from "shelljs";',
                'export { exec } from "child_process";',
            ]) {
                const [result] = await eslint.lintText(source, { filePath: path.join(workspaceRoot, file) });
                assert.ok(result.messages.some((message) => message.ruleId === 'no-restricted-imports'), `${file}: ${source}: ${JSON.stringify(result.messages)}`);
            }
            const [safe] = await eslint.lintText('import { spawn } from "node:child_process"; import type { ChildProcess, SpawnOptions } from "child_process";', { filePath: path.join(workspaceRoot, file) });
            assert.strictEqual(safe.errorCount, 0, JSON.stringify(safe.messages));
        }
        const [normal] = await eslint.lintText('import { spawn } from "child_process";', { filePath: path.join(workspaceRoot, 'src/shell.ts') });
        assert.ok(normal.messages.some((message) => message.ruleId === 'no-restricted-imports'));
    });

    test('requires final literal shell false at spawn sinks despite unknown options keys', async () => {
        const eslint = lintTextEngine();
        for (const extension of ['ts', 'js']) {
            const engine = extension === 'ts' ? eslint : new ESLint({ cwd: workspaceRoot, overrideConfigFile: 'eslint.config.mjs', overrideConfig: { languageOptions: { sourceType: 'module' } } });
            for (const source of [
                'function run(key) { spawn("tool", [], { [key]: true }); }',
                'function run(key) { const options = {}; options[key] = true; spawn("tool", [], options); }',
                'spawn("tool", [], { shell: false, ...options });',
                'spawn("tool", [], { shell: false, [key]: true });',
                'const run = spawn; run("tool", [], options);',
            ]) {
                const [result] = await engine.lintText(`import { spawn } from "child_process"; ${source}`, { filePath: path.join(workspaceRoot, `src/process.${extension}`) });
                assert.ok(result.messages.some((message) => message.ruleId === 'command-guardrails/explicit-spawn-shell'), `${source}: ${JSON.stringify(result.messages)}`);
            }
            const [safe] = await engine.lintText('import { spawn as run } from "child_process"; run("tool", [], { ...options, shell: false }); Reflect.get(data, "name");', { filePath: path.join(workspaceRoot, `src/process.${extension}`) });
            assert.ok(!safe.messages.some((message) => message.ruleId?.startsWith('command-guardrails/')), JSON.stringify(safe.messages));
        }
    });

    test('blocks alternate loaders and runtime adapter imports outside v1', async () => {
        const eslint = lintTextEngine();
        for (const extension of ['ts', 'js']) {
            for (const source of [
                'import { createRequire } from "node:module";',
                'import { getBuiltinModule as load } from "node:process";',
                'import { binding as load } from "node:process";',
                'import { _linkedBinding as load } from "process";',
                'export { binding as load } from "process";',
                'export { _linkedBinding as load } from "node:process";',
                'export { getBuiltinModule as load } from "node:process";',
                'export { getBuiltinModule } from "process";',
                'export * from "node:process";',
                'export * from "process";',
                'export * as runtime from "node:process";',
                'export { default as runtime } from "process";',
                'import * as modules from "module";',
                'const modules = require("node:module");',
                'import("node:module");',
                'import { executeLegacyShellCommand } from "./api/implementation/legacy-shell";',
                'const adapter = require("./api/implementation/legacy-shell.js");',
                'import("./api/implementation/legacy-shell");',
                'export * from "./api/implementation/legacy-shell";',
            ]) {
                // JavaScript imports need module parsing; the production rule is the same.
                const engine = extension === 'js' ? new ESLint({ cwd: workspaceRoot, overrideConfigFile: 'eslint.config.mjs', overrideConfig: { languageOptions: { sourceType: 'module' } } }) : eslint;
                const [result] = await engine.lintText(source, { filePath: path.join(workspaceRoot, `src/shell.${extension}`) });
                assert.ok(result.messages.some((message) => message.ruleId === 'command-guardrails/restricted-command-modules'), `${source}: ${JSON.stringify(result.messages)}`);
            }
        }
        for (const tool of ['helm', 'kubectl']) {
            const [result] = await eslint.lintText('import { executeLegacyShellCommand } from "../legacy-shell";', { filePath: path.join(workspaceRoot, `src/api/implementation/${tool}/v1.ts`) });
            assert.strictEqual(result.errorCount, 0, JSON.stringify(result.messages));
        }
        const [types] = await eslint.lintText('import type { LegacyShellOptions } from "./api/implementation/legacy-shell";', { filePath: path.join(workspaceRoot, 'src/helm.exec.ts') });
        assert.strictEqual(types.errorCount, 0, JSON.stringify(types.messages));
        const [runtime] = await eslint.lintText('import { executeLegacyShellCommand } from "./api/implementation/legacy-shell";', { filePath: path.join(workspaceRoot, 'src/helm.exec.ts') });
        assert.ok(runtime.messages.some((message) => message.ruleId === 'command-guardrails/restricted-command-modules'));
        const [safeExport] = await eslint.lintText('export { platform, cwd } from "node:process";', { filePath: path.join(workspaceRoot, 'src/shell.ts') });
        assert.strictEqual(safeExport.errorCount, 0, JSON.stringify(safeExport.messages));
    });

    test('rejects reflective shell writes in the allowed process boundary and JavaScript', async function () {
        this.timeout(30000);
        const eslint = lintTextEngine();
        for (const extension of ['ts', 'js']) {
            for (const source of [
                'Object.defineProperty(options, "shell", { value: true });',
                'Reflect.defineProperty(options, "shell", { value: "/bin/sh" });',
                'Object.defineProperty(options, "shell", { get() { return true; } });',
                'const key = "sh" + "ell"; Object.defineProperty(options, key, descriptor);',
                'Object["define" + "Property"](options, `shell`, { value: enabled });',
                'const define = Object.defineProperty; define(options, "shell", { value: true });',
                'const { defineProperty: define } = Reflect; define(options, "shell", descriptor);',
                'let define; ({ defineProperty: define } = Object); define(options, "shell", descriptor);',
                'const define = Reflect.defineProperty.bind(Reflect); define(options, "shell", descriptor);',
                'Object.defineProperty.call(Object, options, "shell", { value: true });',
                'const reflect = Reflect; reflect.defineProperty(options, "shell", descriptor);',
                'Reflect.set(options, "shell", true);',
                'Object.defineProperty(options, unknownKey, { value: true });',
                'Reflect.set(options, unknownKey, true);',
                // Descriptor maps must continue to be caught by the property rule.
                'Object.defineProperties(options, { shell: { value: true } });',
                'Object.create(null, { shell: { value: true } });',
            ]) {
                // TypeScript uses the actual spawn-import allowlist. JavaScript has
                // the same shell-property rule, without requiring a typed program.
                const prelude = extension === 'ts' ? 'import { spawn } from "child_process"; ' : '';
                const [result] = await eslint.lintText(`${prelude}const options = {}; ${source} spawn("tool", [], options);`, {
                    filePath: path.join(workspaceRoot, `src/process.${extension}`),
                });
                assert.ok(!result.messages.some((message) => message.fatal), JSON.stringify(result.messages));
                assert.ok(result.messages.some((message) => message.ruleId === 'command-guardrails/no-unverified-shell-option'), `${source}: ${JSON.stringify(result.messages)}`);
            }
            for (const source of [
                'Object.defineProperty(options, "cwd", { value: "/tmp" });',
                'Reflect.defineProperty(options, "windowsHide", { value: true });',
                'Reflect.set(options, "cwd", "/tmp");',
                'options.shell = false;',
                'const optionsWithNoShell = { shell: false };',
            ]) {
                const [result] = await eslint.lintText(`const options = {}; ${source}`, { filePath: path.join(workspaceRoot, `src/process.${extension}`) });
                assert.strictEqual(result.errorCount, 0, `${source}: ${JSON.stringify(result.messages)}`);
            }
        }
    });
});

function lintTextEngine(): ESLint {
    return new ESLint({
        cwd: workspaceRoot,
        overrideConfigFile: 'eslint.config.mjs',
        overrideConfig: {
            languageOptions: {
                parserOptions: {
                    // These probes replace file contents repeatedly. CI single-run
                    // inference uses immutable programs built from the on-disk files.
                    disallowAutomaticSingleRunInference: true,
                },
            },
        },
    });
}

async function lintAll(): Promise<{
    unsafeTypeScriptResults: ESLint.LintResult['messages'][];
    safeTypeScriptMessages: ESLint.LintResult['messages'];
    unsafeJavaScriptResults: ESLint.LintResult['messages'][];
}> {
    const fixtures = [
        ...unsafeTypeScript.map((source, index) => ({ source, extension: '.ts', group: 'unsafe-ts', index })),
        { source: safeTypeScript, extension: '.ts', group: 'safe-ts', index: 0 },
        ...unsafeJavaScript.map((source, index) => ({ source, extension: '.js', group: 'unsafe-js', index })),
    ];
    const filePaths = fixtures.map((fixture, index) =>
        path.join(workspaceRoot, 'src', `eslint-command-guardrail-probe-${process.pid}-${index}${fixture.extension}`)
    );
    filePaths.forEach((filePath, index) => fs.writeFileSync(filePath, fixtures[index].source));
    try {
        const eslint = new ESLint({ cwd: workspaceRoot, overrideConfigFile: 'eslint.config.mjs' });
        const results = await eslint.lintFiles(filePaths);
        const messages = filePaths.map((filePath) => {
            const result = results.find((candidate) => path.resolve(candidate.filePath) === filePath);
            assert.ok(result);
            return result.messages;
        });
        return {
            unsafeTypeScriptResults: fixtures.flatMap((fixture, index) => fixture.group === 'unsafe-ts' ? [messages[index]] : []),
            safeTypeScriptMessages: messages[unsafeTypeScript.length],
            unsafeJavaScriptResults: fixtures.flatMap((fixture, index) => fixture.group === 'unsafe-js' ? [messages[index]] : []),
        };
    } finally {
        filePaths.forEach((filePath) => fs.rmSync(filePath, { force: true }));
    }
}
