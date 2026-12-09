import * as assert from 'assert';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';

interface Step {
    readonly id?: string;
    readonly displayName?: string;
    readonly run?: string;
    readonly script?: string;
    readonly env?: Record<string, string>;
    readonly with?: Record<string, string>;
}

const root = path.resolve(__dirname, '../../..');
const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/main.yml'), 'utf8')) as {
    jobs: { release: { steps: Step[] } };
};
const pipeline = yaml.load(fs.readFileSync(path.join(root, '.pipelines/1es-pipeline.yml'), 'utf8')) as {
    extends: { parameters: { stages: { jobs: { steps: Step[] }[] }[] } };
};

function nodeScript(step: Step | undefined): string {
    const match = (step?.run ?? step?.script ?? '').match(/node <<'NODE'\r?\n([\s\S]*?)\r?\nNODE/);
    assert.ok(match, 'expected an inline Node validation script');
    return match[1];
}

suite('Release pipeline validation', () => {
    let directory: string;
    let environment: NodeJS.ProcessEnv;

    setup(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'k8s-release-validation-'));
        environment = {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: path.join(directory, 'gitconfig'),
            GITHUB_OUTPUT: path.join(directory, 'outputs'),
            NODE_PATH: path.join(root, 'node_modules'),
        };
        fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version: '1.4.2' }));
    });

    teardown(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));

    function git(...args: string[]): string {
        return execFileSync('git', [
            '-c', 'user.name=Release Test', '-c', 'user.email=release@example.invalid',
            '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args,
        ], { cwd: directory, env: environment, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    }

    function initialiseRepository(): string {
        git('init', '--template=', '--initial-branch=main');
        git('add', 'package.json');
        git('commit', '-m', 'Release fixture');
        const remote = path.join(directory, 'remote.git');
        git('init', '--bare', '--template=', remote);
        git('remote', 'add', 'origin', remote);
        return git('rev-parse', 'HEAD');
    }

    function validateRelease(source: string) {
        return spawnSync(process.execPath, ['-e', nodeScript(workflow.jobs.release.steps.find(step => step.id === 'release'))], {
            cwd: directory,
            env: { ...environment, RELEASE_SOURCE_COMMIT: source, GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'f'.repeat(40) },
            encoding: 'utf8',
        });
    }

    test('allows a missing or matching tag and pins automatic tag creation to the explicit source', () => {
        const sha = initialiseRepository();
        for (const existingTag of [false, true]) {
            if (existingTag) {
                git('tag', '1.4.2');
                git('push', 'origin', 'refs/tags/1.4.2');
            }
            fs.writeFileSync(environment.GITHUB_OUTPUT!, '');
            const result = validateRelease(sha);
            assert.strictEqual(result.status, 0, result.stderr);
            assert.strictEqual(fs.readFileSync(environment.GITHUB_OUTPUT!, 'utf8'), `version=1.4.2\nsource_sha=${sha}\n`);
        }
        assert.strictEqual(workflow.jobs.release.steps[0].with?.ref, '${{ inputs.source_commit }}');
        const release = workflow.jobs.release.steps.find(step => step.with?.tag_name);
        assert.strictEqual(release?.with?.tag_name, '${{ steps.release.outputs.version }}');
        assert.strictEqual(release?.with?.target_commitish, '${{ steps.release.outputs.source_sha }}');
    });

    test('rejects missing or symbolic source commits and a checkout at another commit', () => {
        const sha = initialiseRepository();
        git('commit', '--allow-empty', '-m', 'Later commit');
        for (const source of ['', 'main', sha]) {
            assert.notStrictEqual(validateRelease(source).status, 0);
        }
        assert.strictEqual(fs.existsSync(environment.GITHUB_OUTPUT!), false);
    });

    test('reuses an annotated tag but rejects a conflicting source without moving the tag', () => {
        const sha = initialiseRepository();
        const remote = path.join(directory, 'remote.git');
        git('tag', '-a', '-m', 'Release', '1.4.2');
        git('push', 'origin', 'refs/tags/1.4.2');
        const tagObject = git(`--git-dir=${remote}`, 'rev-parse', 'refs/tags/1.4.2');
        const matching = validateRelease(sha);
        assert.strictEqual(matching.status, 0, matching.stderr);
        git('commit', '--allow-empty', '-m', 'Later commit');
        const conflicting = validateRelease(git('rev-parse', 'HEAD'));
        assert.notStrictEqual(conflicting.status, 0);
        assert.ok(conflicting.stderr.includes('Refusing to move it.'));
        assert.strictEqual(git(`--git-dir=${remote}`, 'rev-parse', 'refs/tags/1.4.2'), tagObject);
    });

    const versionStep = pipeline.extends.parameters.stages[0].jobs[0].steps.find(step => step.displayName === 'Verify publishVersion matches package.json');

    test('passes the publish version as environment data and accepts a matching stable version', () => {
        assert.strictEqual(versionStep?.env?.PUBLISH_VERSION, '${{ parameters.publishVersion }}');
        assert.ok(!versionStep?.script?.includes('${{ parameters.publishVersion }}'));
        const result = spawnSync(process.execPath, ['-e', nodeScript(versionStep)], {
            cwd: directory, env: { ...environment, PUBLISH_VERSION: '1.4.2' }, encoding: 'utf8',
        });
        assert.strictEqual(result.status, 0, result.stderr);
    });

    test('rejects empty, mismatched, prerelease and shell-expression publish versions', () => {
        const marker = path.join(directory, 'must-not-exist');
        for (const version of ['', '1.4.3', '1.4.2-beta.1', `$(printf injected > '${marker}')1.4.2`]) {
            const result = spawnSync(process.execPath, ['-e', nodeScript(versionStep)], {
                cwd: directory, env: { ...environment, PUBLISH_VERSION: version }, encoding: 'utf8',
            });
            assert.notStrictEqual(result.status, 0, `accepted ${JSON.stringify(version)}`);
        }
        assert.strictEqual(fs.existsSync(marker), false);
    });
});
