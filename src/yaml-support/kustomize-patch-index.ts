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

// Patch paths keyed by the kustomization that declared them, so that editing one
// kustomization only re-indexes that file.
//
// A key is for comparison only: a normalised fsPath, which on Windows is lower-cased. It
// is not a path to read. A directory there can be case-sensitive -- per-directory NTFS
// case sensitivity, or a case-sensitive share -- and the lower-cased path then names
// nothing. So each entry keeps the URI it was read through, and anything that has to read
// the file again uses that.
interface IndexEntry {
    readonly uri: vscode.Uri;
    readonly paths: readonly string[];
}
const patchesByKustomization = new Map<string, IndexEntry>();

// Keys with a single-file read in flight, against the generation of the most recent such
// read. A first read publishes nothing until it lands, so patchesByKustomization does not
// know about it yet; without this a reconciling scan would have no sign of the key at all
// and would leave it alone, and the read would then publish paths for a kustomization the
// scan had just established was gone. Tracked separately so that such a key is in the
// scan's scope and gets an answer like any other.
//
// The generation is what makes this safe when reads for one key overlap: a bare set has a
// single entry for the key, so the first read to finish would clear the tracking the ones
// still in flight depend on. Only the read that owns the entry removes it, which is always
// the last one to have started. It keeps the read's URI, for the same reason as the index.
interface PendingRead {
    readonly generation: number;
    readonly uri: vscode.Uri;
}
const pendingReads = new Map<string, PendingRead>();

// Reads are asynchronous and can overlap, so a slow read of an earlier revision could
// otherwise finish last and republish stale paths. Every attempt to change what we know
// about a kustomization takes a new token; only the newest token may write.
const generations = new Map<string, number>();

// Scans run one at a time. A scan claims every key it reads, which invalidates any
// single-file read already in flight for that key, so the scan's own answer is then the
// only one there is. Were a newer scan able to overtake it, that answer would be thrown
// away -- and the newer scan's walk need not return the key at all, so nothing would
// answer for it. Instead a rescan asked for while one is running waits for it and then
// runs once, for every caller that asked in the meantime: it starts from what the earlier
// scan committed, so it has nothing to undo.
let runningScan: Promise<void> | undefined;
let queuedScan: Promise<void> | undefined;

// The keys the running scan has taken into scope and not yet committed. A key the walk
// found for the first time is in no other set until the commit, and the directory-
// operation gate below has to be able to see it.
let scanningKeys: ReadonlySet<string> = new Set();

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

// Every kustomization we might publish: not only the ones already indexed, but a first
// read still in flight and a key the running scan has found but not committed. Either of
// those can land after its folder has gone, with bytes read before it went, and nothing
// else would come back for it -- the watcher does not report the files inside a deleted
// folder. So a folder operation, or a folder closing, has to reach all three.
function keysInPlay(): string[] {
    return [...patchesByKustomization.keys(), ...pendingReads.keys(), ...scanningKeys];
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
        // Take a token as well, so that a read still in flight can't resurrect the entry.
        generations.set(key, nextGeneration(key));
        patchesByKustomization.delete(key);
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

    // An event during that scan queues another, for something the first walk may have
    // passed already, so the index is not populated until that one is done too. Its failure
    // is not ours to report: the first scan succeeded, and that is what we were asked for.
    while (queuedScan || runningScan) {
        await (queuedScan ?? runningScan)?.catch(() => undefined);
    }
}

// The handlers for the workspace events above, kept apart from the wiring so that tests
// drive the same gate production does. Each returns the rescan it asked for, if any.

function filesDeleted(files: readonly vscode.Uri[]): Promise<void> {
    return dropKeysUnder(files);
}

// Only the old side is worth testing: a rename cannot bring in a kustomization from
// outside the workspace, so anything newly relevant was already indexed under its
// previous path.
//
// Unless a scan is running. Then a kustomization may be known to nothing but a walk that
// has not returned -- an earlier rename took its old key out, say -- and that walk may
// report it at the path this rename moves it from. So a rename during a scan always asks
// for another. They coalesce, so a run of renames costs one more scan and not one each.
function filesRenamed(files: readonly { readonly oldUri: vscode.Uri }[]): Promise<void> {
    const scanning = runningScan !== undefined;
    const dropped = dropKeysUnder(files.map((file) => file.oldUri));
    return scanning ? rescan() : dropped;
}

// Nothing is at the old paths any more, so every key under them goes now, before the
// reconciling scan: the callbacks above do not wait for that scan, and it may queue, stall
// in its walk, or fail. Each key also takes a token, so a read or a scan in flight for it
// stands aside instead of publishing bytes it read before the folder went. The scan still
// runs, for whatever a rename moved to its new path -- the watcher reports the folder, not
// the files in it, so that is how they are found.
function dropKeysUnder(targets: readonly vscode.Uri[]): Promise<void> {
    const covered = keysInPlay().filter((key) => targets.some((target) => covers(target, key)));
    if (covered.length === 0) {
        return Promise.resolve();
    }
    for (const key of covered) {
        generations.set(key, nextGeneration(key));
        patchesByKustomization.delete(key);
    }
    republish();
    return rescan();
}

// A removed folder's entries go at once rather than when the reconciling scan gets to
// them: that scan may queue behind one already running, and until it commits the folder's
// patch paths would still be suppressing diagnostics. Each key taken out also takes a
// token, so a read or a scan already in flight for it stands aside instead of putting it
// back. The scan still runs, for what a folder being added brings in.
function workspaceFoldersChanged(): Promise<void> {
    const roots = currentRoots();
    let pruned = false;
    for (const key of keysInPlay()) {
        if (!isUnderARoot(key, roots)) {
            generations.set(key, nextGeneration(key));
            pruned = patchesByKustomization.delete(key) || pruned;
        }
    }
    if (pruned) {
        republish();
    }
    return rescan();
}

function rescan(): Promise<void> {
    if (!runningScan) {
        runningScan = scan().finally(() => { runningScan = undefined; });
        return runningScan;
    }
    if (!queuedScan) {
        const next = () => {
            queuedScan = undefined;
            return rescan();
        };
        queuedScan = runningScan.then(next, next);
    }
    return queuedScan;
}

async function scan(): Promise<void> {
    const kustomizations = await forTesting.findFiles(KUSTOMIZATION_GLOB);

    // What this scan will decide. The walk's results are a snapshot, and by the time it
    // returns that snapshot has already aged: an entry may have been published while we
    // were walking, and a read may be in flight for a file the walk never reached. Both
    // are keys in play that the walk does not account for, and the walk cannot settle
    // either -- whether the file is there now is a question to ask again, not one its
    // results answer. So they join the scan's scope and are read like any other key.
    // Reading is the whole answer: paths mean it is there, nothing means it is not, and
    // the commit below does not care which of the two put a key in scope.
    //
    // With one exception, which is a key outside every current workspace folder. The walk
    // only covers those folders, so such a key is one whose folder has been closed, and the
    // file being readable says nothing about whether we should still trust it: the folder
    // is no longer watched, and what it names would sit in the global suppression set for
    // the rest of the session. It is claimed like the rest, so that a read in flight for
    // it cannot publish, but it is not read: it is committed as absent.
    const scope = new Map<string, vscode.Uri>();
    for (const uri of kustomizations) {
        scope.set(normalisePath(uri.fsPath), uri);
    }
    // Each through the URI it was last read through, never one rebuilt from the key: see
    // the note on IndexEntry. A pending read is the newer of the two, so it goes first.
    for (const [key, pending] of pendingReads) {
        if (!scope.has(key)) {
            scope.set(key, pending.uri);
        }
    }
    for (const [key, entry] of patchesByKustomization) {
        if (!scope.has(key)) {
            scope.set(key, entry.uri);
        }
    }

    // Claim every key this scan will decide, before any reading starts, so that the later
    // read always wins: a single-file read beginning after this point takes a newer token
    // and the commit below stands aside for it, while one that began earlier finds its
    // token superseded and discards its own result. The claim is taken in the same turn
    // as the scope above, so nothing can enter between the two.
    const claimed = new Map<string, number>();
    for (const key of scope.keys()) {
        const token = nextGeneration(key);
        generations.set(key, token);
        claimed.set(key, token);
    }
    scanningKeys = new Set(scope.keys());
    try {
        await readAndCommit(scope, claimed);
    } finally {
        scanningKeys = new Set();
    }
}

async function readAndCommit(scope: ReadonlyMap<string, vscode.Uri>, claimed: ReadonlyMap<string, number>): Promise<void> {
    // Read into a private map: nothing reaches the index until every read is done, so the
    // index is never left empty or half-populated while we work.
    const roots = currentRoots();
    const scanned = new Map<string, readonly string[]>();
    await Promise.all(Array.from(scope, async ([key, uri]) => {
        if (!isUnderARoot(key, roots)) {
            return;
        }
        const paths = await readPatchPaths(uri);
        if (paths) {
            scanned.set(key, paths);
        }
    }));

    // Commit synchronously, skipping anything a newer read has claimed in the meantime.
    // A key that appeared after the claim above is not in scope at all, so the watcher's
    // read of it stands: it is newer than anything this scan looked at.
    //
    // The roots are taken again here: the ones above were taken before the reads, and a
    // folder closed while we were reading would otherwise be published from that older
    // answer. The commit is synchronous, so nothing can close a folder between this check
    // and the write.
    const rootsNow = currentRoots();
    for (const key of scope.keys()) {
        if (generations.get(key) !== claimed.get(key)) {
            continue;
        }
        const paths = isUnderARoot(key, rootsNow) ? scanned.get(key) : undefined;
        if (paths) {
            patchesByKustomization.set(key, { uri: scope.get(key)!, paths });
        } else {
            patchesByKustomization.delete(key);
        }
    }

    republish();
}

async function reindexOne(uri: vscode.Uri): Promise<void> {
    await indexKustomization(uri);
    republish();
}

async function indexKustomization(uri: vscode.Uri): Promise<void> {
    const key = normalisePath(uri.fsPath);
    const generation = nextGeneration(key);
    generations.set(key, generation);

    pendingReads.set(key, { generation, uri });
    let paths: readonly string[] | undefined;
    try {
        // The watcher only reports files under the open folders, so this is a backstop,
        // for the same reason the scan has it: a key outside them is not ours to index.
        paths = isUnderARoot(key, currentRoots()) ? await readPatchPaths(uri) : undefined;
    } finally {
        // Only if no later read has taken the key over: that one is still in flight and
        // still needs a scan to be able to find it.
        if (pendingReads.get(key)?.generation === generation) {
            pendingReads.delete(key);
        }
    }

    if (generations.get(key) !== generation) {
        return;  // superseded while we were reading
    }
    // Again at publication, for the same reason as the scan's commit: the folder may have
    // closed while we were reading.
    if (!isUnderARoot(key, currentRoots())) {
        paths = undefined;
    }
    if (paths) {
        patchesByKustomization.set(key, { uri, paths });
    } else {
        patchesByKustomization.delete(key);
    }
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

function nextGeneration(key: string): number {
    return (generations.get(key) ?? 0) + 1;
}

function republish(): void {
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
