import * as assert from 'assert';
import * as path from 'path';
import * as v8 from 'v8';
import * as vm from 'vm';
import * as vscode from 'vscode';

import * as index from '../../src/yaml-support/kustomize-patch-index';

// Exercises the index against the fixture workspace opened by runTest.ts, rather than the
// path parsing covered in kustomize-patch-index.test.ts. The module is driven directly:
// tests run against the TypeScript sources in out/, whereas activating the extension would
// load the webpack bundle in dist/, which is not rebuilt as part of `npm test`.

suite("Kustomize patch index against a workspace", () => {

    suiteSetup(async function () {
        this.timeout(20000);
        const context = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        await index.initialise(context);
    });

    test("...recognises a file the kustomization names as a patch", () => {
        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('patch-deployment.yaml')));
    });

    test("...does not recognise a file listed under resources", () => {
        assert.strictEqual(false, index.isKustomizePatch(fixtureUri('deployment.yaml')));
    });

    test("...does not recognise the kustomization itself", () => {
        assert.strictEqual(false, index.isKustomizePatch(fixtureUri('kustomization.yaml')));
    });

    // kustomize recognises `Kustomization` with no extension as well as the two .yaml/.yml
    // spellings, so the index has to pick it up.
    test("...reads a kustomization named `Kustomization` with no extension", () => {
        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('extensionless', 'patch-service.yaml')));
    });

    test("...does not recognise a file listed under resources of an extensionless kustomization", () => {
        assert.strictEqual(false, index.isKustomizePatch(fixtureUri('extensionless', 'service.yaml')));
    });

    test("...does not recognise a file nothing points at", () => {
        assert.strictEqual(false, index.isKustomizePatch(fixtureUri('not-mentioned-anywhere.yaml')));
    });

    test("...does not recognise documents that aren't files", () => {
        assert.strictEqual(false, index.isKustomizePatch(vscode.Uri.parse('untitled:whatever.yaml')));
    });

});

// A kustomization that exists only as a path: findFiles never returns it, which is what
// puts it outside the scan's scope. The read is supplied by the stub below.
const GHOST_KUSTOMIZATION = ['ghost', 'kustomization.yaml'];
const GHOST_PATCH = ['ghost', 'patch.yaml'];

// Holds open the next `count` reads of `target`, and passes every other read straight
// through -- including a later read of `target` itself. The reads being held open are the
// watcher's; a reconciling scan now reads the keys it has not accounted for, so it reads
// this file too, and holding that read as well would leave the scan unable to finish.
function holdNextReads(target: vscode.Uri, count: number, contents: string): Array<() => void> {
    const gates: Array<() => void> = [];
    let remaining = count;
    const passThrough = index.forTesting.readFile;
    index.forTesting.readFile = async (uri: vscode.Uri) => {
        if (uri.fsPath !== target.fsPath || remaining <= 0) {
            return passThrough(uri);
        }
        remaining--;
        await new Promise<void>((resolve) => gates.push(resolve));
        return Buffer.from(contents);
    };
    return gates;
}

// The race Tatsinnit reported on #2009: a first-time watcher read is still in flight when
// a reconciling scan runs. The key is not in patchesByKustomization yet, so the scan never
// saw it, never claimed a token for it, and the read publishes afterwards -- paths the
// workspace no longer has any file for.
//
// Reproduced here by holding the read open across the scan rather than by removing a
// workspace folder, which needs timing the test cannot control. The mechanic is the same:
// what matters is that the scan does not know about the pending read.
suite("Kustomize patch index, pending read against a rescan", () => {

    const original = index.forTesting.readFile;

    // Reads here publish entries for a kustomization that is not on disk, so the index is
    // put back to what the filesystem says between tests: a leftover ghost entry would
    // give a later test a reconciling scan that prunes the key for an unrelated reason,
    // and the pending-read bookkeeping under test would never be exercised.
    teardown(async () => {
        index.forTesting.readFile = original;
        await index.forTesting.rescan();
    });

    test("...discards a read the reconciling scan did not know about", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const gates = holdNextReads(ghost, 1, 'patches:\n  - path: patch.yaml\n');

        // Starts the read and claims a token, but publishes nothing yet.
        const reading = index.forTesting.reindexOne(ghost);

        // A scan that does not find the ghost: it is not on disk, so findFiles cannot
        // return it, exactly as if its folder had gone. Its own read of the key fails for
        // the same reason, which is the answer that the key is no longer there.
        await index.forTesting.rescan();

        gates[0]();
        await reading;

        assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'a read the scan did not know about published after it');
    });

    test("...keeps tracking an overlapping read when an earlier one for the same key finishes", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const gates = holdNextReads(ghost, 2, 'patches:\n  - path: patch.yaml\n');

        // Two reads of the same kustomization, overlapping -- two edits in quick
        // succession give the watcher exactly this. Each runs synchronously as far as the
        // held read, so both are in flight here.
        const readA = index.forTesting.reindexOne(ghost);
        const readB = index.forTesting.reindexOne(ghost);
        assert.strictEqual(2, gates.length, 'expected both reads to be in flight');

        // The older read lands first. Its own generation guard discards its result; what
        // matters is whether it also drops the tracking the still-pending read needs.
        gates[0]();
        await readA;

        // A scan that does not find the ghost, as before.
        await index.forTesting.rescan();

        gates[1]();
        await readB;

        assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'an earlier read dropped the tracking the scan needed to invalidate a later one');
    });

    test("...still indexes a read that no scan overtook", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        index.forTesting.readFile = async (uri: vscode.Uri) =>
            uri.fsPath === ghost.fsPath
                ? Buffer.from('patches:\n  - path: patch.yaml\n')
                : original(uri);

        await index.forTesting.reindexOne(ghost);

        assert.strictEqual(true, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'the guard rejected a read nothing superseded');
    });

});

// The findFiles() await is its own boundary, and the two schedules below sit on either
// side of it. Both are a key the walk did not return while a read for it was in play, and
// timing alone does not separate them: what does is whether the file is there now. The
// walk's results are a snapshot that has already aged by the time the scan commits, so a
// key it did not return is a question the scan has to ask again rather than answer from
// that snapshot.
suite("Kustomize patch index, the findFiles boundary", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        await index.forTesting.rescan();
    });

    // A kustomization that went with its directory: the file is gone, and a file-level
    // glob never saw it go (microsoft/vscode#60813), which is why a scan reconciles at all.
    test("...prunes a read that landed while the walk was still going", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const gates = holdNextReads(ghost, 1, 'patches:\n  - path: patch.yaml\n');
        let releaseWalk: () => void;
        const walkHeld = new Promise<void>((resolve) => { releaseWalk = resolve; });

        index.forTesting.findFiles = async (glob: string) => {
            await walkHeld;
            return originalFindFiles(glob);  // the ghost is not on disk, so never returned
        };

        const reading = index.forTesting.reindexOne(ghost);
        const scanning = index.forTesting.rescan();  // started, then waiting on the walk

        // The read lands mid-walk: it publishes, and clears its own pending marker, before
        // the scan has reached the point where it decides anything.
        gates[0]();
        await reading;

        releaseWalk!();
        await scanning;

        assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'a read that landed mid-walk left paths for a kustomization the scan did not find');
    });

    // The mirror: the file is there, the walk just passed its directory before it existed.
    // The scan has no result for it and must leave the watcher's read alone.
    test("...keeps a read for a file the walk missed but that is on disk", async function () {
        this.timeout(20000);

        const missed = fixtureUri('extensionless', 'Kustomization');
        const contents = Buffer.from(await originalReadFile(missed)).toString('utf8');
        const gates = holdNextReads(missed, 1, contents);
        let releaseWalk: () => void;
        const walkHeld = new Promise<void>((resolve) => { releaseWalk = resolve; });

        index.forTesting.findFiles = async (glob: string) => {
            await walkHeld;
            const all = await originalFindFiles(glob);
            return all.filter((uri) => uri.fsPath !== missed.fsPath);
        };

        const scanning = index.forTesting.rescan();   // started, waiting on the walk
        const reading = index.forTesting.reindexOne(missed);  // the create the walk missed

        // The walk finishes and the scan claims, with this read still in flight.
        releaseWalk!();
        await scanning;

        gates[0]();
        await reading;

        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('extensionless', 'patch-service.yaml')),
            'the scan discarded a read for a file it had no result for');
    });

});

// Which keys a scan may treat as present. findFiles answers only for the current workspace
// folders, so a key it omits is either a file the walk's snapshot missed, which has to be
// read again, or a file under a folder that is no longer open, which must not be: that
// folder is neither trusted nor watched any more, and its patch paths would otherwise stay
// in the global suppression set for the rest of the session.
suite("Kustomize patch index, keys the walk omitted", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;
    const originalWorkspaceFolders = index.forTesting.workspaceFolders;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        index.forTesting.workspaceFolders = originalWorkspaceFolders;
        await index.forTesting.rescan();
    });

    test("...drops a kustomization whose workspace folder was removed, though it is still readable", async function () {
        this.timeout(20000);

        // A second root, open at first. It need not exist on disk: the reads are stubbed,
        // and always succeed, because the file is still there -- only the folder was closed.
        const removedRoot = vscode.Uri.file(path.join(path.dirname(fixtureRoot().fsPath), 'removed-root'));
        const kustomization = vscode.Uri.joinPath(removedRoot, 'kustomization.yaml');
        const patch = vscode.Uri.joinPath(removedRoot, 'patch.yaml');

        index.forTesting.readFile = async (uri: vscode.Uri) =>
            uri.fsPath === kustomization.fsPath
                ? Buffer.from('patches:\n  - path: patch.yaml\n')
                : originalReadFile(uri);
        index.forTesting.workspaceFolders = () => [
            ...(originalWorkspaceFolders() ?? []),
            { uri: removedRoot, name: 'removed-root', index: 1 },
        ];

        await index.forTesting.reindexOne(kustomization);
        assert.strictEqual(true, index.isKustomizePatch(patch),
            'expected the kustomization to be indexed while its folder was open');

        // The folder is closed; the scan that follows does not walk it.
        index.forTesting.workspaceFolders = originalWorkspaceFolders;
        await index.forTesting.rescan();

        assert.strictEqual(false, index.isKustomizePatch(patch),
            'a kustomization under a removed workspace folder stayed indexed');
    });

    test("...keeps an indexed kustomization in the workspace that the walk's snapshot missed", async function () {
        this.timeout(20000);

        const missed = fixtureUri('extensionless', 'Kustomization');
        index.forTesting.findFiles = async (glob: string) =>
            (await originalFindFiles(glob)).filter((uri) => uri.fsPath !== missed.fsPath);

        await index.forTesting.rescan();

        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('extensionless', 'patch-service.yaml')),
            'the scan dropped a file in the workspace only because the walk did not return it');
    });

});

// Two rescans that overlap. Each claims what it reads, so if the newer one can supersede
// the older after the older has claimed a key, the older one's answer is thrown away while
// the read it invalidated is already gone -- and the newer scan, whose walk omitted the
// key, never asks about it at all.
suite("Kustomize patch index, overlapping rescans", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        await index.forTesting.rescan();
    });

    test("...does not lose a first-time key the older scan claimed from a pending read", async function () {
        this.timeout(20000);

        // A file that exists as far as reads are concerned, but that no walk returns: it
        // was created after the walk passed its directory.
        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const contents = 'patches:\n  - path: patch.yaml\n';
        const gates: Array<() => void> = [];
        let held = 2;  // the watcher's read, then the older scan's
        index.forTesting.readFile = async (uri: vscode.Uri) => {
            if (uri.fsPath !== ghost.fsPath) {
                return originalReadFile(uri);
            }
            if (held > 0) {
                held--;
                await new Promise<void>((resolve) => gates.push(resolve));
            }
            return Buffer.from(contents);
        };

        // The second walk is the newer scan's; hold it so that, if it runs alongside the
        // older scan at all, it is still walking when the watcher's read lands.
        let walks = 0;
        let releaseNewerWalk: () => void;
        const newerWalkHeld = new Promise<void>((resolve) => { releaseNewerWalk = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            walks++;
            if (walks === 2) {
                await newerWalkHeld;
            }
            return originalFindFiles(glob);
        };

        // The watcher's read W: first time this key has been seen, so only pendingReads
        // knows of it.
        const reading = index.forTesting.reindexOne(ghost);

        // The older scan A picks W up from pendingReads, claims it, and holds in its own
        // read of the key.
        const scanA = index.forTesting.rescan();
        await until(() => gates.length === 2);

        // The newer scan B. Whether it walks now or waits for A is what is under test.
        const scanB = index.forTesting.rescan();
        const newerScanRanAlongside = walks === 2;

        // W lands; A has claimed the key, so W discards its result.
        gates[0]();
        await reading;

        // If B is walking alongside A, let it finish first, with no sight of the key.
        releaseNewerWalk!();
        if (newerScanRanAlongside) {
            await scanB;
        }

        // A gets the only answer that says the file is there.
        gates[1]();
        await scanA;
        await scanB;

        assert.strictEqual(true, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'a newer scan discarded the only answer for a key the older one had claimed');
    });

});

// A kustomization whose reads can be held open, and whose directory can be deleted. A held
// read returns the file's contents regardless: those are bytes obtained before the delete,
// which is exactly what makes a read that lands afterwards stale. Every read that starts
// after the delete fails, as it would on disk.
function deletableKustomization(target: vscode.Uri, contents: string) {
    const gates: Array<() => void> = [];
    let toHold = 0;
    let deleted = false;
    const passThrough = index.forTesting.readFile;
    index.forTesting.readFile = async (uri: vscode.Uri) => {
        if (uri.fsPath !== target.fsPath) {
            return passThrough(uri);
        }
        if (toHold > 0) {
            toHold--;
            await new Promise<void>((resolve) => gates.push(resolve));
            return Buffer.from(contents);
        }
        if (deleted) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return Buffer.from(contents);
    };
    return {
        gates,
        holdNext: (count: number) => { toHold += count; },
        delete: () => { deleted = true; },
        isDeleted: () => deleted,
    };
}

// The directory-operation gate. VS Code reports a folder delete or rename and not the
// files inside it, so the gate decides from the path alone whether a kustomization could
// have gone with it. A key it cannot see gets no rescan, and nothing else comes for it.
// That includes keys that are in play but not published yet: a first read still in
// flight, and a key a scan has found but not committed.
suite("Kustomize patch index, a folder delete or rename against keys not yet published", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        await index.forTesting.rescan();
    });

    test("...reconciles a delete of the parent folder while a first read is in flight", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const file = deletableKustomization(ghost, 'patches:\n  - path: patch.yaml\n');
        file.holdNext(1);

        // The watcher's read of a newly created kustomization, holding bytes it got before
        // the folder went.
        const reading = index.forTesting.reindexOne(ghost);
        assert.strictEqual(1, file.gates.length, 'expected the first read to be in flight');

        file.delete();
        await index.forTesting.filesDeleted([fixtureUri('ghost')]);

        file.gates[0]();
        await reading;

        assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'a first read that landed after its folder was deleted stayed indexed');
    });

    test("...reconciles a rename of the parent folder while a first read is in flight", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const file = deletableKustomization(ghost, 'patches:\n  - path: patch.yaml\n');
        file.holdNext(1);

        const reading = index.forTesting.reindexOne(ghost);

        // Nothing is at the old path any more; the new one is the watcher's to report.
        file.delete();
        await index.forTesting.filesRenamed([{ oldUri: fixtureUri('ghost') }]);

        file.gates[0]();
        await reading;

        assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'a first read that landed after its folder was renamed stayed indexed');
    });

    test("...reconciles a delete of the parent folder while a scan is reading a key it found for the first time", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const file = deletableKustomization(ghost, 'patches:\n  - path: patch.yaml\n');
        file.holdNext(1);

        // The walk finds the ghost until it is deleted.
        index.forTesting.findFiles = async (glob: string) => {
            const all = await originalFindFiles(glob);
            return file.isDeleted() ? all : [...all, ghost];
        };

        // The scan's read of the ghost is held: the key is in its private scope only.
        const scanning = index.forTesting.rescan();
        await until(() => file.gates.length === 1);

        file.delete();
        const deleting = index.forTesting.filesDeleted([fixtureUri('ghost')]);

        file.gates[0]();
        await scanning;
        await deleting;

        assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'a key the scan had found but not committed stayed indexed after its folder was deleted');
    });

});

// The production callbacks for these events do not await the rescan they ask for, so the
// delete has to take effect before that scan does anything: the scan may queue, stall in
// its walk, or fail outright, and none of that may leave the deleted kustomization's
// patch paths indexed.
suite("Kustomize patch index, a folder delete or rename before its rescan finishes", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        await index.forTesting.rescan();
    });

    // Holds every walk from here on until it is told to fail.
    function failWalks() {
        let fail: () => void;
        const failed = new Promise<never>((_, reject) => {
            fail = () => reject(new Error('walk failed'));
        });
        failed.catch(() => undefined);  // observed by each walk below, not here
        index.forTesting.findFiles = () => failed;
        return { fail: () => fail() };
    }

    test("...keeps a delete in force while its rescan is held, and after the rescan fails", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const file = deletableKustomization(ghost, 'patches:\n  - path: patch.yaml\n');
        file.holdNext(1);
        const reading = index.forTesting.reindexOne(ghost);

        const walks = failWalks();
        file.delete();
        // Not awaited, as in production.
        const deleting = index.forTesting.filesDeleted([fixtureUri('ghost')]);

        // The first read lands while the rescan is still walking.
        try {
            file.gates[0]();
            await reading;
            assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
                'a first read published a deleted kustomization while its rescan was still walking');
        } finally {
            walks.fail();
            await deleting.catch(() => undefined);
        }
        assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'a deleted kustomization stayed indexed because its rescan failed');
    });

    test("...drops an indexed kustomization as soon as its folder is renamed, whether or not the rescan succeeds", async function () {
        this.timeout(20000);

        const ghost = fixtureUri(...GHOST_KUSTOMIZATION);
        const file = deletableKustomization(ghost, 'patches:\n  - path: patch.yaml\n');
        await index.forTesting.reindexOne(ghost);
        assert.strictEqual(true, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
            'expected the kustomization to be indexed before the rename');

        const walks = failWalks();
        file.delete();
        const renaming = index.forTesting.filesRenamed([{ oldUri: fixtureUri('ghost') }]);

        try {
            assert.strictEqual(false, index.isKustomizePatch(fixtureUri(...GHOST_PATCH)),
                'a renamed folder\'s kustomization stayed indexed until its rescan finished');
        } finally {
            walks.fail();
            await renaming.catch(() => undefined);
        }
    });

});

// Keys are for comparison and URIs are for I/O. On Windows a key is the path lower-cased,
// but a directory there can be case-sensitive (per-directory NTFS case sensitivity, or a
// case-sensitive share), and the lower-cased path then names nothing. A scan rereading a
// key it was not given a URI for has to use the URI the key came from.
//
// Windows key normalisation is switched on through the seam, so this runs on every
// platform; the filesystem is modelled as case-sensitive by the read stub.
suite("Kustomize patch index, paths whose case matters", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;
    const originalCaseInsensitive = index.forTesting.pathsAreCaseInsensitive;
    const originalWorkspaceFolders = index.forTesting.workspaceFolders;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        index.forTesting.pathsAreCaseInsensitive = originalCaseInsensitive;
        // Keys taken while keys were lower-cased would sit beside the real-case ones if the
        // fixture root is itself all lower-case, since they are then still under it. With no
        // folder open every key goes, and goes at once, so the folders can be put back before
        // anything is awaited; the rescan then starts from nothing.
        index.forTesting.workspaceFolders = () => [];
        const rescanned = index.forTesting.workspaceFoldersChanged();
        index.forTesting.workspaceFolders = originalWorkspaceFolders;
        await rescanned;
    });

    test("...rereads a pending key through the URI it came from, not one rebuilt from the key", async function () {
        this.timeout(20000);

        index.forTesting.pathsAreCaseInsensitive = () => true;

        const kustomization = fixtureUri('CaseSensitive', 'Kustomization');
        const patch = fixtureUri('CaseSensitive', 'patch.yaml');
        const contents = 'patches:\n  - path: patch.yaml\n';
        const gates: Array<() => void> = [];
        let held = 1;  // the watcher's read
        const passThrough = index.forTesting.readFile;
        index.forTesting.readFile = async (uri: vscode.Uri) => {
            if (uri.fsPath.toLowerCase() !== kustomization.fsPath.toLowerCase()) {
                return passThrough(uri);
            }
            // A case-sensitive directory: only the exact spelling names the file.
            if (uri.fsPath !== kustomization.fsPath) {
                throw vscode.FileSystemError.FileNotFound(uri);
            }
            if (held > 0) {
                held--;
                await new Promise<void>((resolve) => gates.push(resolve));
            }
            return Buffer.from(contents);
        };

        // The watcher's read is pending; the walk does not return the file (it is not on
        // disk), so the scan has only the key to go on.
        const reading = index.forTesting.reindexOne(kustomization);
        await index.forTesting.rescan();
        gates[0]();
        await reading;

        assert.strictEqual(true, index.isKustomizePatch(patch),
            'the scan reread the key through a lower-cased path and discarded a valid kustomization');
    });

    // Both spellings share a key, so the older walk's result looks like the same file.
    test("...a walk that returns late does not undo a case-only rename", async function () {
        this.timeout(20000);

        index.forTesting.pathsAreCaseInsensitive = () => true;

        const before = fixtureUri('caserename', 'Kustomization');
        const after = fixtureUri('CaseRename', 'Kustomization');
        let at = before;
        const readThrough = index.forTesting.readFile;
        index.forTesting.readFile = async (uri: vscode.Uri) => {
            if (uri.fsPath.toLowerCase() !== before.fsPath.toLowerCase()) {
                return readThrough(uri);
            }
            if (uri.fsPath !== at.fsPath) {
                throw vscode.FileSystemError.FileNotFound(uri);
            }
            return Buffer.from('patches:\n  - path: patch.yaml\n');
        };

        let walks = 0;
        let releaseFirst: () => void;
        const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            const walk = ++walks;
            const seen = at;  // where the file is as this walk passes
            const all = await originalFindFiles(glob);
            if (walk === 1) {
                await firstHeld;
            }
            return [...all, seen];
        };

        const older = index.forTesting.rescan();
        try {
            at = after;
            await index.forTesting.filesRenamed([{ oldUri: fixtureUri('caserename') }]);
            assert.strictEqual(true, index.isKustomizePatch(fixtureUri('CaseRename', 'patch.yaml')),
                'expected the renamed kustomization to be indexed');
        } finally {
            releaseFirst!();
            await older;
        }
        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('CaseRename', 'patch.yaml')),
            'an older walk replaced the current spelling with the one from before the rename');
    });

    // Walks that overlap need not pass the file in the order they started, so the later of
    // two can be the one that saw it before the rename.
    test("...nor does a later walk that passed the file before the rename", async function () {
        this.timeout(20000);

        index.forTesting.pathsAreCaseInsensitive = () => true;

        const before = fixtureUri('caserename', 'Kustomization');
        const after = fixtureUri('CaseRename', 'Kustomization');
        let at = before;
        const readThrough = index.forTesting.readFile;
        index.forTesting.readFile = async (uri: vscode.Uri) => {
            if (uri.fsPath.toLowerCase() !== before.fsPath.toLowerCase()) {
                return readThrough(uri);
            }
            if (uri.fsPath !== at.fsPath) {
                throw vscode.FileSystemError.FileNotFound(uri);
            }
            return Buffer.from('patches:\n  - path: patch.yaml\n');
        };

        const releases: Array<() => void> = [];
        const reports = [after, before, after];  // what each walk saw, in the order they start
        index.forTesting.findFiles = async (glob: string) => {
            const seen = reports[releases.length];
            await new Promise<void>((resolve) => { releases.push(resolve); });
            return [...await originalFindFiles(glob), seen];
        };

        const first = index.forTesting.rescan();
        const second = index.forTesting.rescan();
        at = after;
        // Its own walk stays held: it would put things right, but it may never return.
        const reconciling = index.forTesting.filesRenamed([{ oldUri: fixtureUri('caserename') }]);
        try {
            releases[0]();
            await first;
            assert.strictEqual(true, index.isKustomizePatch(fixtureUri('CaseRename', 'patch.yaml')),
                'expected the renamed kustomization to be indexed');
            releases[1]();
            await second;
            assert.strictEqual(true, index.isKustomizePatch(fixtureUri('CaseRename', 'patch.yaml')),
                'a walk from before the rename replaced the current spelling');
        } finally {
            releases.forEach((release) => release());
            await Promise.all([first, second, reconciling]);
        }
    });

});

// An event that lands while a scan is walking. The walk may already be past the place the
// event is about, so its result cannot be relied on to include it: another scan has to
// follow, and whoever is waiting for the index has to wait for that one too.
suite("Kustomize patch index, an event during a walk", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        await index.forTesting.rescan();
    });

    // A kustomization that is wherever `at` says it is, and nowhere else.
    function movableKustomization(directory: string) {
        const file = { at: fixtureUri(directory, 'kustomization.yaml') };
        const isOurs = (uri: vscode.Uri) => path.basename(path.dirname(uri.fsPath)).startsWith('moving-');
        index.forTesting.readFile = async (uri: vscode.Uri) => {
            if (!isOurs(uri)) {
                return originalReadFile(uri);
            }
            if (uri.fsPath !== file.at.fsPath) {
                throw vscode.FileSystemError.FileNotFound(uri);
            }
            return Buffer.from('patches:\n  - path: patch.yaml\n');
        };
        return file;
    }

    test("...initialise waits for a scan queued while its own was walking", async function () {
        this.timeout(20000);

        const added = movableKustomization('moving-added').at;
        let walks = 0;
        let releaseFirst: () => void;
        const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            const walk = ++walks;
            const all = await originalFindFiles(glob);
            if (walk === 1) {
                await firstHeld;
                return all;  // walked before the folder was added
            }
            // Slow enough that an initialise() that does not wait is done well before it.
            await new Promise((resolve) => setTimeout(resolve, 100));
            return [...all, added];
        };

        const initialising = initialiseAgain();
        const changed = index.forTesting.workspaceFoldersChanged();
        try {
            releaseFirst!();
            await initialising.done;
            assert.strictEqual(true, index.isKustomizePatch(fixtureUri('moving-added', 'patch.yaml')),
                'initialise finished before the scan queued during it');
        } finally {
            await changed;
            initialising.dispose();
        }
    });

    test("...initialise does not fail because a scan queued during it did", async function () {
        this.timeout(20000);

        let walks = 0;
        index.forTesting.findFiles = async (glob: string) => {
            if (++walks > 1) {
                throw new Error('walk failed');
            }
            return originalFindFiles(glob);
        };

        const initialising = initialiseAgain();
        const changed = index.forTesting.workspaceFoldersChanged().catch(() => undefined);
        try {
            await initialising.done;
            await changed;
            assert.strictEqual(2, walks, 'expected the queued scan to have run');
        } finally {
            initialising.dispose();
        }
    });

    test("...finds a folder renamed again while the first rename's scan is walking", async function () {
        this.timeout(20000);

        const file = movableKustomization('moving-a');
        await index.forTesting.reindexOne(file.at);
        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('moving-a', 'patch.yaml')),
            'expected the kustomization to be indexed before the renames');

        let walks = 0;
        let releaseFirst: () => void;
        const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            const walk = ++walks;
            const seen = file.at;  // where the file is as this walk passes
            const all = await originalFindFiles(glob);
            if (walk === 1) {
                await firstHeld;
            }
            return [...all, seen];
        };

        file.at = fixtureUri('moving-b', 'kustomization.yaml');
        const first = index.forTesting.filesRenamed([{ oldUri: fixtureUri('moving-a') }]);

        // The first rename took the only key out, and the walk has not returned the new one,
        // so nothing in play is under the folder this one moves.
        file.at = fixtureUri('moving-c', 'kustomization.yaml');
        const second = index.forTesting.filesRenamed([{ oldUri: fixtureUri('moving-b') }]);

        releaseFirst!();
        await first;
        await second;

        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('moving-c', 'patch.yaml')),
            'a rename during a walk left the final location unindexed');
        assert.strictEqual(false, index.isKustomizePatch(fixtureUri('moving-b', 'patch.yaml')),
            'the intermediate location stayed indexed');
    });

    test("...a rename on another provider does not hide a local file at the same path", async function () {
        this.timeout(20000);

        const file = movableKustomization('moving-a');
        let walks = 0;
        let release: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            if (++walks > 1) {
                throw new Error('the reconciling walk failed');
            }
            await held;
            return [...await originalFindFiles(glob), file.at];
        };

        const running = index.forTesting.rescan();
        const renaming = index.forTesting.filesRenamed([{ oldUri: fixtureUri('moving-a').with({ scheme: 'memfs' }) }]);
        renaming.catch(() => undefined);
        release!();
        await running;
        assert.strictEqual(true, index.isKustomizePatch(fixtureUri('moving-a', 'patch.yaml')),
            'the walk ignored a local kustomization that was not renamed');
    });

    // The event handlers do not wait for the scans they start.
    test("...a scan nobody waits for does not reject unhandled when it fails", async function () {
        this.timeout(20000);

        const failure = new Error('the event walk failed');
        const unhandled: unknown[] = [];
        const listener = (reason: unknown) => { unhandled.push(reason); };
        let walks = 0;
        let release: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            if (++walks === 2) {
                throw failure;
            }
            await held;
            return originalFindFiles(glob);
        };

        process.on('unhandledRejection', listener);
        const { done, dispose } = initialiseAgain();
        try {
            index.forTesting.workspaceFoldersChanged();
            await new Promise((resolve) => setTimeout(resolve, 100));
            assert.strictEqual(2, walks);
            assert.strictEqual(false, unhandled.includes(failure), 'the failed scan rejected unhandled');
        } finally {
            release!();
            await done;
            dispose();
            process.removeListener('unhandledRejection', listener);
        }
    });

    test("...a rename of an indexed folder during a walk asks for one more walk, not two", async function () {
        this.timeout(20000);

        const file = movableKustomization('moving-a');
        await index.forTesting.reindexOne(file.at);

        let walks = 0;
        let release: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            walks++;
            await held;
            return originalFindFiles(glob);
        };

        const running = index.forTesting.rescan();
        const renaming = index.forTesting.filesRenamed([{ oldUri: fixtureUri('moving-a') }]);
        try {
            assert.strictEqual(2, walks);
        } finally {
            release!();
            await running;
            await renaming;
        }
    });

});

// A workspace folder removed while something is reading under it. Whatever decided the
// key belonged to an open folder decided it before the removal, so the decision has to be
// made again at the moment of publishing, and the removal itself must not wait on a scan
// to take effect.
suite("Kustomize patch index, a workspace folder removed mid-read", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;
    const originalWorkspaceFolders = index.forTesting.workspaceFolders;

    teardown(async () => {
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        index.forTesting.workspaceFolders = originalWorkspaceFolders;
        await index.forTesting.rescan();
    });

    // A second root, as in the removed-root test above. Its kustomization stays readable
    // throughout: only the folder is closed.
    function withExtraRoot(name: string) {
        const root = vscode.Uri.file(path.join(path.dirname(fixtureRoot().fsPath), name));
        const kustomization = vscode.Uri.joinPath(root, 'kustomization.yaml');
        const patch = vscode.Uri.joinPath(root, 'patch.yaml');
        const file = deletableKustomization(kustomization, 'patches:\n  - path: patch.yaml\n');
        const open = () => {
            index.forTesting.workspaceFolders = () => [
                ...(originalWorkspaceFolders() ?? []),
                { uri: root, name, index: 1 },
            ];
        };
        const close = () => { index.forTesting.workspaceFolders = originalWorkspaceFolders; };
        return { kustomization, patch, file, open, close };
    }

    // Holds the walk of every scan after the first `passed`, until released.
    function holdWalksAfter(passed: number) {
        let walks = 0;
        let release: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        index.forTesting.findFiles = async (glob: string) => {
            walks++;
            if (walks > passed) {
                await held;
            }
            return originalFindFiles(glob);
        };
        return { release: () => release() };
    }

    test("...does not let a scan reading under the removed folder publish it", async function () {
        this.timeout(20000);

        const extra = withExtraRoot('removed-mid-scan');
        extra.open();
        await index.forTesting.reindexOne(extra.kustomization);
        assert.strictEqual(true, index.isKustomizePatch(extra.patch),
            'expected the kustomization to be indexed while its folder was open');

        // Scan A reads the key while the folder is still open, and is held there.
        extra.file.holdNext(1);
        const walks = holdWalksAfter(1);
        const scanA = index.forTesting.rescan();
        await until(() => extra.file.gates.length === 1);

        // The folder closes; its reconciling scan queues behind A and is held in its walk.
        extra.close();
        const removal = index.forTesting.rescan();

        try {
            extra.file.gates[0]();
            await scanA;

            assert.strictEqual(false, index.isKustomizePatch(extra.patch),
                'a scan that started before the folder was removed published it afterwards');
        } finally {
            walks.release();
            await removal;
        }
    });

    test("...does not let a watcher read under the removed folder publish it", async function () {
        this.timeout(20000);

        const extra = withExtraRoot('removed-mid-read');
        extra.open();
        extra.file.holdNext(1);
        const reading = index.forTesting.reindexOne(extra.kustomization);

        // No scan at all here: the read is the only thing in play when the folder closes.
        extra.close();
        extra.file.gates[0]();
        await reading;

        assert.strictEqual(false, index.isKustomizePatch(extra.patch),
            'a read that started before the folder was removed published it afterwards');
    });

    test("...drops the removed folder's entries without waiting for a scan", async function () {
        this.timeout(20000);

        const extra = withExtraRoot('removed-before-scan');
        extra.open();
        await index.forTesting.reindexOne(extra.kustomization);
        assert.strictEqual(true, index.isKustomizePatch(extra.patch),
            'expected the kustomization to be indexed while its folder was open');

        // Every walk from here on is held, so no scan can finish: whatever happens has to
        // happen in the folder-change handler itself.
        const walks = holdWalksAfter(0);
        extra.close();
        const changed = index.forTesting.workspaceFoldersChanged();

        try {
            assert.strictEqual(false, index.isKustomizePatch(extra.patch),
                'the removed folder stayed indexed until a scan could finish');
        } finally {
            walks.release();
            await changed;
        }
    });

});

// A read or a walk that never comes back, as on a network share that has gone away. It may
// hold up the answer for its own file, and nothing else: not a later scan, and not anyone
// waiting on the index once the folder it is under has been closed.
suite("Kustomize patch index, a stalled read or walk", () => {

    const originalReadFile = index.forTesting.readFile;
    const originalFindFiles = index.forTesting.findFiles;
    const originalWorkspaceFolders = index.forTesting.workspaceFolders;
    let releaseStalled: () => void;
    let stalled: Promise<void>;

    setup(() => {
        stalled = new Promise<void>((resolve) => { releaseStalled = resolve; });
    });

    teardown(async () => {
        releaseStalled();
        index.forTesting.readFile = originalReadFile;
        index.forTesting.findFiles = originalFindFiles;
        index.forTesting.workspaceFolders = originalWorkspaceFolders;
        await index.forTesting.rescan();
    });

    // Extra workspace folders, each holding one kustomization. The walk reports those of the
    // folders open when it starts; a read under `stalledRoot` hangs until teardown.
    function extraRoots(stalledRoot?: string) {
        const parent = path.dirname(fixtureRoot().fsPath);
        const root = (name: string) => vscode.Uri.file(path.join(parent, name));
        const state = { open: [] as string[], stalledReads: 0 };
        index.forTesting.workspaceFolders = () => [
            ...(originalWorkspaceFolders() ?? []),
            ...state.open.map((name, i) => ({ uri: root(name), name, index: i + 1 })),
        ];
        index.forTesting.findFiles = async (glob: string) => {
            const extra = state.open.map((name) => vscode.Uri.joinPath(root(name), 'kustomization.yaml'));
            return [...await originalFindFiles(glob), ...extra];
        };
        index.forTesting.readFile = async (uri: vscode.Uri) => {
            const name = path.basename(path.dirname(uri.fsPath));
            if (!name.startsWith('extra-')) {
                return originalReadFile(uri);
            }
            if (name === stalledRoot) {
                state.stalledReads++;
                await stalled;
            }
            return Buffer.from('patches:\n  - path: patch.yaml\n');
        };
        const indexed = (name: string) => index.isKustomizePatch(vscode.Uri.joinPath(root(name), 'patch.yaml'));
        const kustomization = (name: string) => vscode.Uri.joinPath(root(name), 'kustomization.yaml');
        return { state, indexed, kustomization };
    }

    test("...a later scan indexes a new folder while a read elsewhere is stalled", async function () {
        this.timeout(20000);

        const { state, indexed } = extraRoots('extra-stalled');
        state.open = ['extra-stalled'];
        index.forTesting.workspaceFoldersChanged();
        await until(() => state.stalledReads > 0);

        // Both folders stay open, so the later scan meets the stalled file as well.
        state.open = ['extra-stalled', 'extra-added'];
        index.forTesting.workspaceFoldersChanged();
        await until(() => indexed('extra-added'));

        assert.strictEqual(false, indexed('extra-stalled'));
    });

    test("...closing the folder a read is stalled under lets everything waiting on it finish", async function () {
        this.timeout(20000);

        const { state, indexed } = extraRoots('extra-stalled');
        state.open = ['extra-stalled'];
        let finished = 0;
        const count = () => { finished++; };
        index.forTesting.workspaceFoldersChanged().then(count);
        await until(() => state.stalledReads > 0);

        state.open = ['extra-added'];
        index.forTesting.workspaceFoldersChanged().then(count);
        await until(() => finished === 2);

        assert.strictEqual(true, indexed('extra-added'));

        // The read comes back after all, for a folder that is no longer open.
        releaseStalled();
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.strictEqual(false, indexed('extra-stalled'), 'a stalled read published a closed folder');
    });

    test("...a later scan is not held up by a stalled walk", async function () {
        this.timeout(20000);

        const { state, indexed } = extraRoots();
        const walk = index.forTesting.findFiles;
        let walks = 0;
        index.forTesting.findFiles = async (glob: string) => {
            if (++walks === 1) {
                await stalled;
            }
            return walk(glob);
        };
        const first = index.forTesting.rescan();

        state.open = ['extra-added'];
        index.forTesting.workspaceFoldersChanged();
        await until(() => indexed('extra-added'));

        // The old walk returning late does not disturb what the newer scan found.
        releaseStalled();
        await first;
        assert.strictEqual(true, indexed('extra-added'));
    });

    // A watcher's read taking over from the initial scan's lets that scan finish, but the
    // index still has no answer for the file, so whoever awaits it has to go on waiting.
    async function initialiseWithReadTakenOver() {
        const roots = extraRoots('extra-stalled');
        roots.state.open = ['extra-stalled'];
        const initialising = initialiseAgain();
        const progress = { done: false };
        initialising.done.then(() => { progress.done = true; });
        await until(() => roots.state.stalledReads === 1);
        const reading = index.forTesting.reindexOne(roots.kustomization('extra-stalled'));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { ...roots, initialising, progress, reading };
    }

    test("...initialise waits for a watcher read that took over from its scan's", async function () {
        this.timeout(20000);

        const { indexed, initialising, progress, reading } = await initialiseWithReadTakenOver();
        try {
            assert.strictEqual(false, progress.done, 'initialise finished with a read still outstanding');
            releaseStalled();
            await initialising.done;
            assert.strictEqual(true, indexed('extra-stalled'), 'initialise finished before the patch was indexed');
        } finally {
            releaseStalled();
            await reading;
            initialising.dispose();
        }
    });

    test("...initialise stops waiting for that read when its folder is closed", async function () {
        this.timeout(20000);

        const { state, indexed, initialising, progress, reading } = await initialiseWithReadTakenOver();
        try {
            assert.strictEqual(false, progress.done, 'initialise finished with a read still outstanding');
            state.open = [];
            index.forTesting.workspaceFoldersChanged();
            await until(() => progress.done);
            assert.strictEqual(false, indexed('extra-stalled'));
        } finally {
            releaseStalled();
            await reading;
            initialising.dispose();
        }
    });

    // A superseded read cannot be cancelled, so it goes on occupying the provider.
    test("...repeated scans do not pile up reads of a stalled file", async function () {
        this.timeout(20000);

        const { state, indexed } = extraRoots('extra-stalled');
        state.open = ['extra-stalled'];
        const walk = index.forTesting.findFiles;
        let walked = 0;
        index.forTesting.findFiles = async (glob: string) => {
            const found = await walk(glob);
            walked++;
            return found;
        };
        const scans: Promise<void>[] = [];
        for (let i = 1; i <= 6; i++) {
            scans.push(index.forTesting.rescan());
            await until(() => walked === i);
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.strictEqual(2, state.stalledReads, 'expected at most two reads of the stalled file');

        // The last claim still gets a read of its own, begun after it was made.
        releaseStalled();
        await Promise.all(scans);
        assert.strictEqual(3, state.stalledReads);
        assert.strictEqual(true, indexed('extra-stalled'));
    });

    // Nor do the claims waiting for one of those reads to land: a superseded one is garbage.
    test("...superseded claims on a stalled file are not kept", async function () {
        this.timeout(20000);

        const { state, kustomization } = extraRoots('extra-stalled');
        state.open = ['extra-stalled'];
        v8.setFlagsFromString('--expose-gc');
        const gc: () => void = vm.runInNewContext('gc');

        // Each claim's URI lives as long as the claim does.
        const claims: { deref(): object | undefined }[] = [];
        const claim = () => {
            const uri = kustomization('extra-stalled');
            claims.push(new (globalThis as any).WeakRef(uri));
            index.forTesting.reindexOne(uri);
        };
        for (let i = 0; i < 100; i++) {
            claim();
        }
        assert.strictEqual(2, state.stalledReads);

        // Two are reading and one is waiting. The engine may hold on to another or so, but
        // what is kept must not grow with the number of claims.
        const kept = () => claims.filter((c) => c.deref()).length;
        for (let i = 0; i < 50 && kept() > 10; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            gc();
        }
        assert.ok(kept() <= 10, `${kept()} of ${claims.length} claims are still held`);
    });

    test("...a scan that finds several kustomizations reports one change", async function () {
        this.timeout(20000);

        const { state, indexed } = extraRoots();
        let changes = 0;
        const subscription = index.onDidChange(() => { changes++; });
        try {
            state.open = ['extra-one', 'extra-two', 'extra-three'];
            await index.forTesting.workspaceFoldersChanged();
            assert.ok(state.open.every(indexed), 'expected every folder to be indexed');
            assert.strictEqual(1, changes);
        } finally {
            subscription.dispose();
        }
    });

});

function initialiseAgain() {
    const context = { subscriptions: [] as vscode.Disposable[] };
    const done = index.initialise(context as unknown as vscode.ExtensionContext);
    // The emitter is the module's own and outlives this call, so it is left alone.
    const dispose = () => context.subscriptions
        .filter((d) => !(d instanceof vscode.EventEmitter))
        .forEach((d) => d.dispose());
    return { done, dispose };
}

async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(condition(), 'timed out waiting for the schedule to reach the expected point');
}

function fixtureRoot(): vscode.Uri {
    const folders = vscode.workspace.workspaceFolders;
    assert.ok(folders && folders.length > 0, 'expected the fixture workspace to be open');
    return folders[0].uri;
}

function fixtureUri(...segments: string[]): vscode.Uri {
    const folders = vscode.workspace.workspaceFolders;
    assert.ok(folders && folders.length > 0, 'expected the fixture workspace to be open');
    return vscode.Uri.file(path.join(folders[0].uri.fsPath, ...segments));
}
