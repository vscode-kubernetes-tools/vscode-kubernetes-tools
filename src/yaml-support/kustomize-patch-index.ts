import * as path from 'path';
import * as vscode from 'vscode';
import * as yaml from 'js-yaml';

// Kustomize patch files are partial resources by design: they carry only the fields to be
// merged over a base, so they legitimately lack properties the schema requires and
// resources the linters expect. Treating them as complete Kubernetes objects produces
// warnings about a file that is correct.
//
// We can't tell that from the file itself - a patch looks like a truncated resource, and
// so does a resource someone is halfway through writing. What does distinguish them is
// that a kustomization.yaml names the patch. So we index what the kustomizations in the
// workspace point at, and let the consideration filter exclude those files.
//
// The lookup must be synchronous: vscode-yaml's schema contributor API is synchronous, and
// linting runs on every keystroke. Hence an index maintained in the background rather than
// reading kustomization.yaml on demand.
//
// Parsing here is a sink for untrusted workspace content: activation reads every matching
// kustomization, including files nobody opened. So the index parses with CORE_SCHEMA rather
// than the default. That drops merge keys outright instead of relying on the merge budget
// the default schema applies, and drops `!!omap` with them; both have been the subject of
// CPU-exhaustion advisories. A kustomization needs neither.

// The three names kustomize itself recognises, and only those: see
// RecognizedKustomizationFileNames in kustomize's api/konfig/general.go. In particular
// `Kustomization` carries no extension, and `Kustomization.yaml` is not a kustomization at
// all on a case-sensitive filesystem.
const KUSTOMIZATION_GLOB = '**/{kustomization.yaml,kustomization.yml,Kustomization}';

// Bounds on what one kustomization may cost us. Every one of these is far beyond what a
// real kustomization reaches -- they exist so that a crafted file cannot stall the
// extension host or inflate a small input into a large retained set. Exceeding a limit
// drops the entry rather than truncating: a half-read kustomization would silently
// un-exclude the patches it did not get to, and over-reporting beats hiding.
const MAX_KUSTOMIZATION_BYTES = 1024 * 1024;
const MAX_PATCH_ENTRIES = 2048;
const MAX_PATH_LENGTH = 4096;

// How many reads of one file may be outstanding at once. A read cannot be cancelled, so one
// that nobody wants any more still occupies the filesystem provider until it lands, and on a
// share that has gone away that may be never. Two lets a newer read overtake a stuck one.
const MAX_READS_PER_KEY = 2;

// Patch paths keyed by the kustomization that declared them, so that editing one
// kustomization only re-indexes that file.
//
// A key is for comparison only: a normalised fsPath, which on Windows is lower-cased. It
// is not a path to read. A directory there can be case-sensitive -- per-directory NTFS
// case sensitivity, or a case-sensitive share -- and the lower-cased path then names
// nothing. So each entry keeps the URI it was read through, and anything that has to read
// the file again uses that.
//
// Where such a directory holds a case-only rename, both spellings share a key. `seenAt` says
// which is current: it orders the sightings of a file, a walk's counting from when the walk
// began, since that is all its results can vouch for.
interface Sighting {
    readonly uri: vscode.Uri;
    readonly seenAt: number;
}
let sightings = 0;

interface IndexEntry extends Sighting {
    readonly paths: readonly string[];
}
const patchesByKustomization = new Map<string, IndexEntry>();

// The read in flight for each key, if there is one. A first read publishes nothing until it
// lands, so patchesByKustomization does not know about its key yet; this is how a scan or a
// folder operation finds it.
//
// There is at most one per key that counts. Starting a read supersedes the one before it,
// as does anything else that settles what we know about the key, such as a delete. A
// superseded read writes nothing, and whoever was waiting on it is let go at once rather
// than when it lands, since a read of a share that has gone away may never do so.
//
// So a key's answer always belongs to the newest claim on it, and a claim that needs an
// answer comes with a read of its own. No read depends on a scan surviving to commit it,
// which is what lets scans overlap: one stuck on a file holds up that file and no other.
interface PendingRead extends Sighting {
    readonly supersede: () => void;
}
const pendingReads = new Map<string, PendingRead>();

// The reads actually outstanding for each key, including superseded ones that have yet to
// land, and the claim waiting for one of them to, if there is one. See MAX_READS_PER_KEY.
// Only the newest claim counts, so there is only ever one to keep.
interface OutstandingReads {
    count: number;
    startWaiting?: () => void;
}
const outstandingReads = new Map<string, OutstandingReads>();

// Scans and watcher reads that have not finished. A superseded read counts as finished, and
// whatever superseded it is either in here itself or has settled the key, so once this is
// empty nothing is left to be answered.
const activeWork = new Set<Promise<void>>();

// How many scans are still walking the workspace, and the paths renamed away while any was,
// each with when it last happened, in the order `seenAt` uses. A walk that began before then
// may have passed a file there before the rename, so what it reports under the path is out
// of date. Shared by all the walks and emptied when the last one returns.
let walksInProgress = 0;
const renamedAway = new Map<string, number>();

let allPatchPaths = new Set<string>();

const onDidChangeEmitter = new vscode.EventEmitter<void>();

// Fires whenever the set of known patch files changes. Editing a kustomization without
// altering the files it names as patches does not fire. Consumers should re-evaluate any
// documents they have already processed.
//
// It says nothing about the initial scan, which is what awaiting initialise() is for.
export const onDidChange = onDidChangeEmitter.event;

export function isKustomizePatch(uri: vscode.Uri): boolean {
    if (uri.scheme !== 'file') {
        return false;
    }
    return allPatchPaths.has(normalisePath(uri.fsPath));
}

// Whether a folder operation at `target` takes the kustomization `key` with it.
function covers(target: vscode.Uri, key: string): boolean {
    return target.scheme === 'file' && isAtOrUnder(key, normalisePath(target.fsPath));
}

// Every kustomization we might publish: the ones already indexed, and those with a read in
// flight. The latter can land after its folder has gone, with bytes read before it went, and
// nothing else would come back for it -- the watcher does not report the files inside a
// deleted folder. So a folder operation, or a folder closing, has to reach both.
function keysInPlay(): Set<string> {
    return new Set([...patchesByKustomization.keys(), ...pendingReads.keys()]);
}

// Whether `candidate` is `container` itself or sits somewhere beneath it. Compared a
// segment at a time rather than as raw strings, so that /work/overlay is not taken to
// contain /work/overlay-2. Exported for testing.
//
// This is lexical: a symlink inside the root pointing outside it still resolves outside.
// Closing that means a filesystem call per entry, and isKustomizePatch has to stay
// synchronous for vscode-yaml's contributor API, so it would have to happen during
// indexing.
export function isAtOrUnder(candidate: string, container: string): boolean {
    if (candidate === container) {
        return true;
    }
    const prefix = container.endsWith(path.sep) ? container : container + path.sep;
    return candidate.startsWith(prefix);
}

export async function initialise(context: vscode.ExtensionContext): Promise<void> {
    const watcher = vscode.workspace.createFileSystemWatcher(KUSTOMIZATION_GLOB);
    context.subscriptions.push(watcher, onDidChangeEmitter);

    watcher.onDidCreate(reindexOne, undefined, context.subscriptions);
    watcher.onDidChange(reindexOne, undefined, context.subscriptions);
    watcher.onDidDelete((uri) => {
        const key = normalisePath(uri.fsPath);
        drop(key);
        republish();
    }, undefined, context.subscriptions);

    vscode.workspace.onDidChangeWorkspaceFolders(() => { workspaceFoldersChanged(); }, undefined, context.subscriptions);

    // A file-level glob never sees a kustomization disappear along with the directory it
    // lives in: VS Code reports the folder operation and not the files inside it, so
    // onDidDelete does not fire (microsoft/vscode#60813, #90746, #110923). Left alone the
    // entry stays indexed for the rest of the session, still excluding whatever now sits
    // at those paths; a rename compounds it, because the patches under the new name are
    // not indexed either and their false diagnostics come back.
    //
    // These two events cover deletes and renames made through VS Code, which is where
    // folders are usually moved about. Reconcile with a full scan, but only when the
    // operation actually reaches a kustomization we know of.
    vscode.workspace.onDidDeleteFiles((e) => { filesDeleted(e.files); }, undefined, context.subscriptions);
    vscode.workspace.onDidRenameFiles((e) => { filesRenamed(e.files); }, undefined, context.subscriptions);

    // Awaited, unlike the rescans above: a caller has to be able to know the index is
    // populated before it decides anything about the documents already open. See the note
    // at the call site in extension.ts for why that matters.
    await rescan();

    // An event during that scan starts another, for something the first walk may have passed
    // already, or a read that takes over from one of the scan's. The index is not populated
    // until those are done too. Their failure is not ours to report: the first scan
    // succeeded, and that is what we were asked for.
    while (activeWork.size > 0) {
        await Promise.allSettled(activeWork);
    }
}

// The handlers for the workspace events above, kept apart from the wiring so that tests
// drive the same gate production does. Each returns the rescan it asked for, if any.

function filesDeleted(files: readonly vscode.Uri[]): Promise<void> {
    return dropKeysUnder(files, false);
}

// Only the old side is worth testing: a rename cannot bring in a kustomization from
// outside the workspace, so anything newly relevant was already indexed under its
// previous path.
//
// Unless a walk is in progress. Then a kustomization may be known to nothing but that walk
// -- an earlier rename took its old key out, say -- and the walk may report it at the path
// this rename moves it from. So a rename during a walk always asks for another.
function filesRenamed(files: readonly { readonly oldUri: vscode.Uri }[]): Promise<void> {
    const oldUris = files.map((file) => file.oldUri);
    if (walksInProgress > 0) {
        const renamedAt = ++sightings;
        oldUris.filter((uri) => uri.scheme === 'file').forEach((uri) => renamedAway.set(uri.fsPath, renamedAt));
    }
    return dropKeysUnder(oldUris, walksInProgress > 0);
}

// Nothing is at the old paths any more, so every key under them goes now, before the
// reconciling scan: the callbacks above do not wait for that scan, and it may stall in its
// walk, or fail. The scan still runs, for whatever a rename moved to its new path -- the
// watcher reports the folder, not the files in it, so that is how they are found. With no
// key to drop there is nothing to reconcile, unless `alwaysRescan` says otherwise.
function dropKeysUnder(targets: readonly vscode.Uri[], alwaysRescan: boolean): Promise<void> {
    const covered = [...keysInPlay()].filter((key) => targets.some((target) => covers(target, key)));
    if (covered.length === 0 && !alwaysRescan) {
        return Promise.resolve();
    }
    covered.forEach(drop);
    republish();
    return rescan();
}

// A removed folder's entries go at once rather than when the reconciling scan gets to
// them: until it does, the folder's patch paths would still be suppressing diagnostics. The
// scan still runs, for what a folder being added brings in.
function workspaceFoldersChanged(): Promise<void> {
    const roots = currentRoots();
    [...keysInPlay()].filter((key) => !isUnderARoot(key, roots)).forEach(drop);
    republish();
    return rescan();
}

// Forgets a key, and sees to it that a read in flight for it cannot bring it back.
function drop(key: string): void {
    pendingReads.get(key)?.supersede();
    patchesByKustomization.delete(key);
}

function rescan(): Promise<void> {
    return track(scan());
}

function track(work: Promise<void>): Promise<void> {
    const running: Promise<void> = work.finally(() => { activeWork.delete(running); });
    activeWork.add(running);
    // The event handlers do not wait for what they start, so a failure is reported here.
    // Anyone who does wait still sees it.
    running.catch((err) => console.error('Kustomize patch index: failed to scan the workspace', err));
    return running;
}

// Scans may overlap, and need no ordering between them. Each reads every key it takes into
// scope, so whichever claims a key last also has the newest answer for it, and one whose
// walk returns late only asks again about files that may have moved on since.
async function scan(): Promise<void> {
    let kustomizations: vscode.Uri[];
    const walkedAt = ++sightings;
    let outOfDate: string[] = [];
    walksInProgress++;
    try {
        kustomizations = await forTesting.findFiles(KUSTOMIZATION_GLOB);
    } finally {
        outOfDate = [...renamedAway].filter(([, renamedAt]) => renamedAt > walkedAt).map(([old]) => old);
        if (--walksInProgress === 0) {
            renamedAway.clear();
        }
    }

    // What this scan will decide. The walk's results are a snapshot, and by the time it
    // returns that snapshot has already aged: an entry may have been published while we
    // were walking, and a read may be in flight for a file the walk never reached. Both
    // are keys in play that the walk does not account for, and the walk cannot settle
    // either -- whether the file is there now is a question to ask again, not one its
    // results answer. So they join the scan's scope and are read like any other key.
    // Reading is the whole answer: paths mean it is there, nothing means it is not.
    const scope = new Map<string, Sighting>();
    for (const uri of kustomizations) {
        // Compared as spelled, not as keys: after a case-only rename the two paths share a
        // key. If something is at the old path again, the rename's own scan finds it.
        if (outOfDate.some((old) => isAtOrUnder(uri.fsPath, old))) {
            continue;
        }
        scope.set(normalisePath(uri.fsPath), { uri, seenAt: walkedAt });
    }
    // Each through the URI it was last read through, never one rebuilt from the key: see
    // the note on IndexEntry. That also goes for a key the walk did return, if the file has
    // been seen since the walk began. A pending read is the newer of the two, so it goes
    // first.
    for (const known of [pendingReads, patchesByKustomization]) {
        for (const [key, { uri, seenAt }] of known) {
            const found = scope.get(key);
            if (!found || found.seenAt < seenAt) {
                scope.set(key, { uri, seenAt });
            }
        }
    }

    // Every read starts in the same turn as the scope is taken, so nothing can enter
    // between the two, and a watcher's read that starts after this supersedes ours. Each
    // key is committed as its read lands, so that a stalled one keeps back only itself; an
    // entry already indexed stays as it was until then.
    await Promise.all(Array.from(scope.values(), async (sighting) => {
        await indexKustomization(sighting);
        republishSoon();
    }));
    republish();
}

function reindexOne(uri: vscode.Uri): Promise<void> {
    return track(indexKustomization({ uri, seenAt: ++sightings }).then(republish));
}

// Reads one kustomization and records what it says, unless something newer has claimed the
// key by the time the read lands. Returns as soon as either has happened.
async function indexKustomization({ uri, seenAt }: Sighting): Promise<void> {
    const key = normalisePath(uri.fsPath);
    pendingReads.get(key)?.supersede();

    let superseded = false;
    await new Promise<void>((resolve) => {
        pendingReads.set(key, {
            uri,
            seenAt,
            supersede: () => {
                superseded = true;
                pendingReads.delete(key);
                const reads = outstandingReads.get(key);
                if (reads) {
                    reads.startWaiting = undefined;
                }
                resolve();
            },
        });

        // A key outside every open folder is one whose folder has been closed. The file
        // being readable says nothing about whether we should still trust it: the folder is
        // no longer watched, and what it names would sit in the global suppression set for
        // the rest of the session. So it is not read, and is recorded as absent.
        const reading = isUnderARoot(key, currentRoots())
            ? readWithinLimit(key, uri)
            : Promise.resolve(undefined);
        reading.then((result) => {
            if (!superseded) {
                pendingReads.delete(key);
                // Again now that the read has landed, as the folder may have closed since.
                // This and the write are in one turn, so nothing can come between them.
                const paths = isUnderARoot(key, currentRoots()) ? result : undefined;
                if (paths) {
                    patchesByKustomization.set(key, { uri, seenAt, paths });
                } else {
                    patchesByKustomization.delete(key);
                }
            }
            resolve();
        });
    });
}

// Reads one kustomization, at once if MAX_READS_PER_KEY allows and otherwise as soon as an
// earlier read of it lands. The wait is for a read of our own rather than for that one's
// answer, which may be from before whatever prompted this. A claim superseded while it waits
// never reads and its promise never settles: superseding it has already let its waiters go.
function readWithinLimit(key: string, uri: vscode.Uri): Promise<readonly string[] | undefined> {
    const reads = outstandingReads.get(key) ?? { count: 0 };
    outstandingReads.set(key, reads);

    const read = async () => {
        reads.count++;
        const paths = await readPatchPaths(uri);
        reads.count--;
        const startWaiting = reads.startWaiting;
        reads.startWaiting = undefined;
        startWaiting?.();
        if (reads.count === 0) {
            outstandingReads.delete(key);
        }
        return paths;
    };

    if (reads.count < MAX_READS_PER_KEY) {
        return read();
    }
    return new Promise((resolve) => {
        reads.startWaiting = () => resolve(read());
    });
}

// The open workspace folders, as normalised keys. Only file-scheme folders: the index
// itself only ever holds file paths.
function currentRoots(): readonly string[] {
    return (forTesting.workspaceFolders() ?? [])
        .filter((folder) => folder.uri.scheme === 'file')
        .map((folder) => normalisePath(folder.uri.fsPath));
}

function isUnderARoot(key: string, roots: readonly string[]): boolean {
    return roots.some((root) => isAtOrUnder(key, root));
}

// The seams, and the only ones in this file. The interleavings that need covering are
// owned by watcher and search timing -- a read in flight across a reconciling scan, and a
// watcher event landing while the workspace walk is still going -- so a test cannot reach
// them without holding a read or the walk open itself -- and a closed workspace folder,
// which a test cannot close without closing the fixture workspace with it -- and Windows
// path normalisation, which a test on another platform would otherwise never exercise.
// Production always uses the defaults below.
export const forTesting = {
    readFile: (uri: vscode.Uri): Thenable<Uint8Array> => vscode.workspace.fs.readFile(uri),
    findFiles: (glob: string): Thenable<vscode.Uri[]> => vscode.workspace.findFiles(glob),
    workspaceFolders: (): readonly vscode.WorkspaceFolder[] | undefined => vscode.workspace.workspaceFolders,
    pathsAreCaseInsensitive: (): boolean => process.platform === 'win32',
    reindexOne: (uri: vscode.Uri): Promise<void> => reindexOne(uri),
    rescan: (): Promise<void> => rescan(),
    filesDeleted: (files: readonly vscode.Uri[]): Promise<void> => filesDeleted(files),
    filesRenamed: (files: readonly { readonly oldUri: vscode.Uri }[]): Promise<void> => filesRenamed(files),
    workspaceFoldersChanged: (): Promise<void> => workspaceFoldersChanged(),
};

// The index's parse step. Exported so the schema choice is covered by a test rather than
// being a line anyone could quietly revert to yaml.load's default.
export function parseKustomization(text: string): unknown {
    return yaml.load(text, { schema: yaml.CORE_SCHEMA });
}

// The patch paths one kustomization names, or undefined if it could not be read at all --
// unreadable, or mid-edit and not yet valid YAML. Callers drop what they knew in that
// case rather than keeping a stale answer: over-reporting warnings is better than hiding
// them.
async function readPatchPaths(uri: vscode.Uri): Promise<readonly string[] | undefined> {
    try {
        const bytes = await forTesting.readFile(uri);
        if (bytes.byteLength > MAX_KUSTOMIZATION_BYTES) {
            return undefined;  // treated as unreadable: see the note on the limits
        }
        const parsed = parseKustomization(Buffer.from(bytes).toString('utf8'));
        return patchFilePaths(parsed, path.dirname(uri.fsPath));
    } catch {
        return undefined;
    }
}

// How long a scan lets changes gather before publishing them, when it is not yet done.
const REPUBLISH_DELAY_MS = 50;

let republishTimer: NodeJS.Timeout | undefined;

// For a scan's reads, which land one by one. Each change published costs consumers a
// re-lint of every open document, so those landing together are published together, without
// waiting for any that stall.
function republishSoon(): void {
    republishTimer ??= setTimeout(republish, REPUBLISH_DELAY_MS);
}

function republish(): void {
    clearTimeout(republishTimer);
    republishTimer = undefined;

    const combined = new Set<string>();
    for (const { paths } of patchesByKustomization.values()) {
        for (const p of paths) {
            combined.add(p);
        }
    }

    // Editing a kustomization usually leaves the patch paths alone, and every event costs
    // consumers a schema invalidation and a re-lint, so say nothing when nothing changed.
    if (sameContents(allPatchPaths, combined)) {
        return;
    }

    allPatchPaths = combined;
    onDidChangeEmitter.fire();
}

function sameContents(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
    if (left.size !== right.size) {
        return false;
    }
    for (const item of left) {
        if (!right.has(item)) {
            return false;
        }
    }
    return true;
}

// Extracts the files a kustomization declares as patches, resolved against the directory
// containing it. Exported for testing.
//
// Only patch fields are considered. Entries under `resources` are complete objects and
// must keep their schema and lint support.
export function patchFilePaths(kustomization: unknown, containingDirectory: string): readonly string[] {
    if (!kustomization || typeof kustomization !== 'object') {
        return [];
    }

    const k = kustomization as Record<string, unknown>;
    // A set, not a list: the same patch named twice costs us nothing twice, and the cap
    // below should count what we retain rather than what was written.
    const paths = new Set<string>();

    const addFile = (entry: unknown) => {
        if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_PATH_LENGTH) {
            return;
        }
        if (paths.size >= MAX_PATCH_ENTRIES) {
            return;
        }
        if (isInlinePatch(entry) || isRemoteReference(entry)) {
            return;
        }
        if (path.isAbsolute(entry)) {
            return;  // see the note below
        }
        const resolved = path.resolve(containingDirectory, entry);
        if (resolved.length > MAX_PATH_LENGTH) {
            return;
        }
        // Kustomize loads patches under LoadRestrictionsRootOnly by default: a patch
        // target outside the kustomization's own directory is rejected. Match that. The
        // index is a suppression set, so without this a kustomization could turn off
        // schema and lint diagnostics for any open document on the machine -- an absolute
        // entry because path.resolve returns it unchanged, a `../` entry by walking out,
        // and across workspace folders either way, since the set is global.
        if (!isAtOrUnder(normalisePath(resolved), normalisePath(containingDirectory))) {
            return;
        }
        paths.add(normalisePath(resolved));
    };

    // patches: entries are { path } for a file or { patch } for an inline patch.
    for (const entry of asArray(k.patches)) {
        if (entry && typeof entry === 'object') {
            addFile((entry as Record<string, unknown>).path);
        }
    }

    // patchesJson6902: deprecated, same { path } shape.
    for (const entry of asArray(k.patchesJson6902)) {
        if (entry && typeof entry === 'object') {
            addFile((entry as Record<string, unknown>).path);
        }
    }

    // patchesStrategicMerge: deprecated, entries are either a file path or inline YAML.
    for (const entry of asArray(k.patchesStrategicMerge)) {
        addFile(entry);
    }

    return Array.from(paths);
}

function asArray(value: unknown): readonly unknown[] {
    return Array.isArray(value) ? value : [];
}

// `patchesStrategicMerge` allows the patch body to be written inline instead of being
// pointed at. A file path never spans lines, so a newline is a reliable tell.
function isInlinePatch(entry: string): boolean {
    return entry.includes('\n');
}

// Kustomize accepts remote references in several forms. None of them name a local file.
function isRemoteReference(entry: string): boolean {
    return /^(https?:\/\/|git@|[a-z][a-z0-9+.-]*::)/i.test(entry) || entry.startsWith('github.com/');
}

// Windows paths reach us with inconsistent drive-letter casing, so compare
// case-insensitively there. Elsewhere paths are compared exactly: a case mismatch would
// break kustomize itself on a case-sensitive filesystem, so it isn't ours to paper over.
function normalisePath(fsPath: string): string {
    return forTesting.pathsAreCaseInsensitive() ? fsPath.toLowerCase() : fsPath;
}
