import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ESLint } from 'eslint';

const workspaceRoot = path.resolve(__dirname, '../../..');

const unsafeTypeScript = [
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
].join('\n');

const unsafeJavaScript = [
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
});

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
