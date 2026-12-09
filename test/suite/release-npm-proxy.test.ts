import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';

interface PipelineStep {
    bash?: string;
    task?: string;
    displayName?: string;
}

interface PipelineJob {
    job: string;
    variables: Record<string, string>;
    steps: PipelineStep[];
}

interface ReleasePipeline {
    extends: { parameters: { stages: { stage: string; jobs: PipelineJob[] }[] } };
}

suite('Release npm proxy', () => {
    const root = path.resolve(__dirname, '../../..');
    const pipeline = yaml.load(fs.readFileSync(path.join(root, '.pipelines/1es-pipeline.yml'), 'utf8')) as ReleasePipeline;
    const build = pipeline.extends.parameters.stages.find((stage) => stage.stage === 'Build')!;
    const job = build.jobs.find((candidate) => candidate.job === 'BuildAndSign')!;
    const registry = 'https://packagefeedproxy.microsoft.io/npm/';

    test('restores locked packages through the public proxy without feed authentication', () => {
        assert.strictEqual(job.variables.NPM_CONFIG_REGISTRY, registry);
        assert.strictEqual(job.variables.NPM_CONFIG_REPLACE_REGISTRY_HOST, 'npmjs');
        assert.ok(!job.steps.some((step) => step.task === 'npmAuthenticate@0'));
        const restore = job.steps.find((step) => step.bash?.includes('npm ci'))!;
        assert.ok(restore.bash!.includes('git diff --exit-code -- package.json package-lock.json'));
    });

    test('writes the public registry to the isolated npm configuration', () => {
        const configure = job.steps.find((step) => step.displayName === 'Configure npm feed')!;
        const script = /node <<'NODE'\n([\s\S]*?)\nNODE/.exec(configure.bash!)![1];
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-npm-proxy-'));
        const userconfig = path.join(directory, 'release.npmrc');
        try {
            childProcess.execFileSync(process.execPath, ['-e', script], {
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NPM_CONFIG_REGISTRY: job.variables.NPM_CONFIG_REGISTRY, NPM_CONFIG_USERCONFIG: userconfig }
            });
            assert.strictEqual(fs.readFileSync(userconfig, 'utf8'), `registry=${registry}\n`);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
