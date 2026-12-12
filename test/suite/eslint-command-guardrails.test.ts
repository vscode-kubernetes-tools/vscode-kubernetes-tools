import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { ESLint } from 'eslint';

let fixtureIndex = 0;

suite('ESLint command guardrails', () => {
    test('rejects boolean shell option aliases', async () => {
        const results = await lint([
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
        ]);
        for (const messages of results) {
            assert.ok(messages.some((message) => message.ruleId === 'command-guardrails/no-unverified-shell-option'));
        }
    });

    test('allows verified Shell service fields and literal false', async () => {
        const [messages] = await lint([[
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
        ].join('\n')]);

        assert.ok(!messages.some((message) => message.ruleId === 'command-guardrails/no-unverified-shell-option'));
        assert.ok(!messages.some((message) => message.fatal));
    });

    test('rejects JavaScript shell aliases', async () => {
        const results = await lint([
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
        ], '.js');
        for (const messages of results) {
            assert.ok(messages.some((message) => message.ruleId === 'command-guardrails/no-unverified-shell-option'));
        }
    });
});

async function lint(sources: readonly string[], extension = '.ts'): Promise<ESLint.LintResult['messages'][]> {
    const filePaths = sources.map(() =>
        path.join(process.cwd(), 'src', `eslint-command-guardrail-probe-${process.pid}-${fixtureIndex++}${extension}`)
    );
    filePaths.forEach((filePath, index) => fs.writeFileSync(filePath, sources[index]));
    try {
        const eslint = new ESLint({ cwd: process.cwd(), overrideConfigFile: 'eslint.config.mjs' });
        const results = await eslint.lintFiles(filePaths);
        return filePaths.map((filePath) => {
            const result = results.find((candidate) => path.resolve(candidate.filePath) === filePath);
            assert.ok(result);
            return result.messages;
        });
    } finally {
        filePaths.forEach((filePath) => fs.rmSync(filePath, { force: true }));
    }
}
