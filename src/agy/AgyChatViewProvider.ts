import * as vscode from 'vscode';
import { spawn, ChildProcess } from 'node:child_process';
import { createReadStream, promises as fs, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { filterSlashCommands } from './slashCommands';
import { parseAnnotationTitle, pickTitle } from './titles';
import { parseQuota, supportsUsage } from './quota';
import { LEAN_EFFORT, chatEnv } from './lean';
import {
    ParsedModel,
    parseModels,
    modelIds,
    modelLabelMap,
    modelEncodesEffort,
    buildOrchestratorSettingsArg,
    OrchestratorOverrides,
    readOrchestratorDefaults,
    supportsOrchestratorSettings,
    validateModelId,
} from './models';
import {
    createTranscriptAccumulator,
    DEFAULT_REPLAY_PAGE_SIZE,
    extractTitleFromLine,
    ParsedTranscript,
    sliceReplayPage,
} from './transcript';
export { ParsedModel };

const IS_WIN = process.platform === 'win32';

/** Where agy keeps one SQLite database per conversation. */
function conversationsDir(): string {
    const home = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || homedir();
    return path.join(home, '.gemini', 'antigravity-cli', 'conversations');
}

/** Where agy's own /rename keeps a conversation's name. */
function annotationsDir(): string {
    return path.join(path.dirname(brainDir()), 'annotations');
}

/** Where agy writes conversation artifacts: generated images and .md wrappers. */
function brainDir(): string {
    const home = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || homedir();
    return path.join(home, '.gemini', 'antigravity-cli', 'brain');
}

/** Where agy keeps user-level settings (read-only by this extension). */
function agySettingsFile(): string {
    const home = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || homedir();
    return path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
}

function validateMode(mode: string): string {
    const m = String(mode || '').trim();
    return ['plan', 'accept-edits'].includes(m) ? m : '';
}

function validateEffort(effort: string): string {
    const e = String(effort || '').trim();
    return ['low', 'medium', 'high', 'xhigh', 'max'].includes(e) ? e : '';
}

function validateSessionId(id: string): string {
    const s = String(id || '').trim();
    return /^[a-zA-Z0-9_-]+$/.test(s) ? s : '';
}

/**
 * What /compact asks for. The reply becomes the only thing the next agy
 * conversation knows about this one, so it has to stand on its own.
 */
const COMPACT_PROMPT =
    'Summarize this conversation so it can continue in a fresh session that ' +
    'has no other memory of it. Do not call any tools. Cover: the goal and the ' +
    'user\'s explicit requests; decisions made and why; files, functions and ' +
    'commands that matter (exact paths and names); what is done; what is still ' +
    'open or broken; and the next step. Be dense and specific. Reply with the ' +
    'summary only.';

const INIT_PROMPT =
    'Analyze this codebase and create an AGENTS.md file at the workspace root ' +
    '(or improve the existing one) for future agent sessions. Include: build, ' +
    'test, lint and run commands; how to run a single test; and the high-level ' +
    'architecture that takes reading several files to understand. Keep it ' +
    'concise and do not list things that are obvious from the file tree.';

const REVIEW_PROMPT =
    'Review the uncommitted changes in this repository (run git status and git ' +
    'diff). Report correctness bugs first, then risky or unclear code, with ' +
    'file:line references. Do not edit any files.';

interface RunOptions {
    /** What the transcript shows for the user turn, when it is not the prompt. */
    display?: string;
    /** This turn is a /compact summary: on success, start fresh from it. */
    compact?: boolean;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v)$/i;

export interface CodeContextRange {
    startLine: number;
    endLine: number;
    text: string;
}

export interface CodeContextItem {
    id: string;
    kind?: 'file' | 'selection' | 'folder' | 'image' | 'terminal' | 'problem';
    uri: string;
    relativePath: string;
    languageId: string;
    documentVersion: number;
    isDirty: boolean;
    ranges: CodeContextRange[];
    sizeBytes?: number;
    fileCount?: number;
}

interface CachedTurn {
    role: string;
    text: string;
}

interface CachedConversation {
    id: string;
    title: string;
    /** Set when the user renamed it in the panel, as opposed to auto-titling. */
    renamedAt?: number;
    lastAccessedAt: number;
    turns: CachedTurn[];
}

/**
 * Thread-safe serialised conversation repository.
 * Keeps workspace transcripts in workspaceState with explicit LRU eviction.
 */
export class ConversationRepository {
    private writeChain = Promise.resolve();

    constructor(private readonly workspaceState: vscode.Memento) {}

    /**
     * Copy transcripts and titles from the pre-4.1.4 globalState keys. Without
     * this, upgrading hid every saved reply and title. Runs once per workspace;
     * the legacy keys are left in place for other workspaces to migrate from.
     */
    public async migrateLegacy(globalState: vscode.Memento): Promise<void> {
        const FLAG = 'antigravity.legacyMigrated';
        if (this.workspaceState.get<boolean>(FLAG, false)) return;
        const transcripts = globalState.get<Record<string, CachedTurn[]>>('antigravity.transcripts', {});
        const titles = globalState.get<Record<string, string>>('antigravity.titles', {});
        const ids = new Set([...Object.keys(transcripts), ...Object.keys(titles)]);
        if (ids.size) {
            await this.enqueueWrite(async () => {
                const store = this.workspaceState.get<Record<string, CachedConversation>>('antigravity.conversations', {});
                for (const id of ids) {
                    if (store[id]) continue;
                    store[id] = {
                        id,
                        title: titles[id] || '',
                        lastAccessedAt: 0,
                        turns: (transcripts[id] || []).slice(-60),
                    };
                }
                const keys = Object.keys(store);
                if (keys.length > 40) {
                    keys.map((k) => store[k])
                        .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)
                        .slice(0, keys.length - 40)
                        .forEach((item) => { delete store[item.id]; });
                }
                await this.workspaceState.update('antigravity.conversations', store);
            });
        }
        await this.workspaceState.update(FLAG, true);
    }

    private enqueueWrite<T>(op: () => Promise<T>): Promise<T> {
        const promise = this.writeChain.then(op, op);
        this.writeChain = promise.then(() => {}, () => {});
        return promise;
    }

    public async saveTurn(id: string, role: 'user' | 'assistant', text: string, titleHint?: string): Promise<void> {
        if (!id || !text.trim()) return;
        return this.enqueueWrite(async () => {
            const store = this.workspaceState.get<Record<string, CachedConversation>>('antigravity.conversations', {});
            const existing = store[id] || {
                id,
                title: titleHint || text.trim().slice(0, 60),
                lastAccessedAt: Date.now(),
                turns: [],
            };
            existing.lastAccessedAt = Date.now();
            if (titleHint && (!existing.title || existing.title.startsWith('Untitled'))) {
                existing.title = titleHint;
            }
            existing.turns.push({ role, text });
            existing.turns = existing.turns.slice(-60);
            store[id] = existing;

            const keys = Object.keys(store);
            if (keys.length > 40) {
                const sorted = keys
                    .map((k) => store[k])
                    .filter(Boolean)
                    .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
                const toRemove = sorted.slice(0, keys.length - 40);
                for (const item of toRemove) {
                    delete store[item.id];
                }
            }
            await this.workspaceState.update('antigravity.conversations', store);
        });
    }

    public getSavedTurns(id: string): CachedTurn[] {
        if (!id) return [];
        const store = this.workspaceState.get<Record<string, CachedConversation>>('antigravity.conversations', {});
        return store[id]?.turns || [];
    }

    public getTitle(id: string): string {
        if (!id) return '';
        const store = this.workspaceState.get<Record<string, CachedConversation>>('antigravity.conversations', {});
        return store[id]?.title || '';
    }

    public getRenamedAt(id: string): number {
        const store = this.workspaceState.get<Record<string, CachedConversation>>('antigravity.conversations', {});
        return store[id]?.renamedAt || 0;
    }

    public async setTitle(id: string, title: string, renamed = false): Promise<void> {
        if (!id || !title.trim()) return;
        return this.enqueueWrite(async () => {
            const store = this.workspaceState.get<Record<string, CachedConversation>>('antigravity.conversations', {});
            const existing = store[id] || { id, title: '', lastAccessedAt: Date.now(), turns: [] };
            existing.title = title.trim().slice(0, 60);
            if (renamed) existing.renamedAt = Date.now();
            store[id] = existing;
            await this.workspaceState.update('antigravity.conversations', store);
        });
    }
}

/** Immutable state snapshot representing an active execution run. */
interface ActiveRun {
    id: number;
    child: ChildProcess;
    conversationIdAtStart: string;
    epoch: number;
    /** What the user sees: their text, or the command (/init) that made it. */
    prompt: string;
    /** What agy was asked; a retry must resend this, not the display text. */
    input: string;
    opts: RunOptions;
    assistantText: string;
    pendingTurns: Array<{ role: 'user' | 'assistant'; text: string }>;
    toolDenied: boolean;
    reportedError: boolean;
    finalised: boolean;
}

export class AgyChatViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewId = 'antigravity.chat';

    private view?: vscode.WebviewView;
    private repository!: ConversationRepository;
    private activeRun?: ActiveRun;
    private nextRunId = 1;
    private conversationId = '';
    private started = false;
    private epoch = 0;
    private pasteSeq = 0;
    private runStartedAt = 0;
    /** Set by /compact; prepended to the first prompt of the next conversation. */
    private compactSummary = '';
    private availabilityService = new ModelAvailabilityService();
    /** Set once the probe finds an agy that has `agy usage`. */
    private canReadQuota = false;
    private agyVersion = '';
    private modelLabels: Record<string, string> = {};
    private cliOrchestratorDefaults: OrchestratorOverrides = {};
    private quotaChild?: ChildProcess;
    private replayCache?: { id: string; file: string; mtimeMs: number; parsed: ParsedTranscript };
    private titleCache = new Map<string, string>();

    constructor(private readonly context: vscode.ExtensionContext) {
        this.repository = new ConversationRepository(context.workspaceState);
        void this.repository.migrateLegacy(context.globalState);
    }

    private get model(): string {
        return this.context.globalState.get<string>('antigravity.model', '');
    }

    private get mode(): string {
        return this.context.globalState.get<string>('antigravity.mode', '');
    }

    private get effort(): string {
        return this.context.globalState.get<string>('antigravity.effort', LEAN_EFFORT);
    }

    private get sandbox(): boolean {
        return this.context.globalState.get<boolean>('antigravity.sandbox', false);
    }

    private get tools(): boolean {
        return this.context.globalState.get<boolean>('antigravity.tools', true);
    }

    private get toolsChosen(): boolean {
        return this.context.globalState.get<boolean>('antigravity.toolsChosen', false);
    }

    private get orchestratorPlanner(): string {
        return this.context.globalState.get<string>('antigravity.orchestratorPlanner', '');
    }

    private get orchestratorExecutor(): string {
        return this.context.globalState.get<string>('antigravity.orchestratorExecutor', '');
    }

    private get orchestratorPlannerLabel(): string {
        return this.context.globalState.get<string>('antigravity.orchestratorPlannerLabel', '');
    }

    private get orchestratorExecutorLabel(): string {
        return this.context.globalState.get<string>('antigravity.orchestratorExecutorLabel', '');
    }

    private async refreshCliOrchestratorDefaults(): Promise<void> {
        try {
            const raw = await fs.readFile(agySettingsFile(), 'utf8');
            this.cliOrchestratorDefaults = readOrchestratorDefaults(raw);
        } catch {
            this.cliOrchestratorDefaults = {};
        }
    }

    private isActive(run: ActiveRun): boolean {
        return this.activeRun === run && !run.finalised && run.epoch === this.epoch;
    }

    private async killActiveRun(): Promise<void> {
        if (!this.activeRun) return;
        const run = this.activeRun;
        run.finalised = true;
        this.activeRun = undefined;
        const child = run.child;
        try {
            if (IS_WIN && child.pid) {
                spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']);
            } else {
                child.kill('SIGTERM');
            }
        } catch {
            /* best effort */
        }
        await new Promise<void>((res) => {
            if (child.killed || child.exitCode !== null) {
                res();
                return;
            }
            const timer = setTimeout(res, 2000);
            child.once('close', () => {
                clearTimeout(timer);
                res();
            });
        });
    }

    private async resetTo(id: string): Promise<void> {
        await this.killActiveRun();
        this.epoch++;
        this.conversationId = id;
        this.started = false;
        this.compactSummary = '';
        this.replayCache = undefined;
        this.post({ type: 'resumed', id, title: id ? await this.sessionTitle(id) : '' });
    }

    public async newSession(): Promise<void> {
        await this.resetTo('');
    }

    public async addEditorSelections(editor: vscode.TextEditor): Promise<void> {
        const ranges = editor.selections
            .filter((selection) => !selection.isEmpty)
            .map((selection) => ({
                startLine: selection.start.line + 1,
                endLine: selection.end.line + 1,
                text: editor.document.getText(selection),
            }));

        if (!ranges.length) return;

        const item: CodeContextItem = {
            id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 7),
            uri: editor.document.uri.toString(),
            relativePath: vscode.workspace.asRelativePath(editor.document.uri, false),
            languageId: editor.document.languageId,
            documentVersion: editor.document.version,
            isDirty: editor.document.isDirty,
            ranges,
        };

        if (this.view) {
            this.view.show?.(true);
        } else {
            await vscode.commands.executeCommand('antigravity.chat.focus');
        }
        this.post({
            type: 'addCodeContext',
            item,
        });
    }

    public async addFileContext(uri: vscode.Uri): Promise<void> {
        let sizeBytes = 0;
        try {
            const stat = await vscode.workspace.fs.stat(uri);
            sizeBytes = stat.size;
        } catch { /* best effort */ }

        const item: CodeContextItem = {
            id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 7),
            kind: 'file',
            uri: uri.toString(),
            relativePath: vscode.workspace.asRelativePath(uri, false),
            languageId: '',
            documentVersion: 0,
            isDirty: false,
            ranges: [],
            sizeBytes,
        };

        if (this.view) {
            this.view.show?.(true);
        } else {
            await vscode.commands.executeCommand('antigravity.chat.focus');
        }
        this.post({ type: 'addCodeContext', item });
    }

    public async addFolderContext(uri: vscode.Uri): Promise<void> {
        let fileCount = 0;
        try {
            const entries = await vscode.workspace.fs.readDirectory(uri);
            fileCount = entries.filter(([, type]) => type === vscode.FileType.File).length;
        } catch { /* best effort */ }

        const item: CodeContextItem = {
            id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 7),
            kind: 'folder',
            uri: uri.toString(),
            relativePath: vscode.workspace.asRelativePath(uri, false),
            languageId: '',
            documentVersion: 0,
            isDirty: false,
            ranges: [],
            fileCount,
        };

        if (this.view) {
            this.view.show?.(true);
        } else {
            await vscode.commands.executeCommand('antigravity.chat.focus');
        }
        this.post({ type: 'addCodeContext', item });
    }

    public async ask(text: string): Promise<void> {
        if (this.view) {
            this.view.show?.(true);
        } else {
            await vscode.commands.executeCommand('antigravity.chat.focus');
        }
        this.post({ type: 'externalPrompt', text });
        await this.run(text);
    }

    private repairModel(bad: string, originalErr?: string): void {
        const cli = this.resolveAgy();
        let settled = false;
        const giveUp = (msg: string) => {
            if (settled) return;
            settled = true;
            this.context.globalState.update('antigravity.model', '');
            // Reset the selection, not the menu — we have no fresher list than
            // the one the panel is already showing.
            this.post({ type: 'models', current: '' });
            this.post({ type: 'error', text: msg });
        };
        if (!cli) {
            giveUp('The selected model is not available; reset to default.');
            return;
        }
        let child: ChildProcess;
        try {
            child = spawn(cli, ['models'], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
        } catch {
            giveUp('The selected model is not available; reset to default.');
            return;
        }
        const timer = setTimeout(() => {
            try { child.kill(); } catch { /* already gone */ }
            giveUp('The selected model is not available; reset to default.');
        }, 10000);

        let out = '';
        child.stdout?.on('data', (b) => { out += b.toString('utf8'); });
        // Drained, not ignored: an unread pipe fills and stalls the child.
        child.stderr?.resume();
        child.on('error', () => {
            clearTimeout(timer);
            giveUp('The selected model is not available; reset to default.');
        });
        child.on('close', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const parsed = parseModels(out);
            const ids = modelIds(parsed);
            const labels = modelLabelMap(parsed);
            this.modelLabels = labels;
            const strip = (m: string) => m.replace(/^(gemini|claude|gpt|gpt-oss)-/, '');
            const altMatch = ids.find((m) => m !== bad && (strip(m) === bad || strip(m) === strip(bad) || m.endsWith('-' + bad)));

            if (altMatch) {
                this.context.globalState.update('antigravity.model', altMatch);
                this.post({ type: 'models', models: ids, modelLabels: labels, current: altMatch });
                this.post({
                    type: 'error',
                    text: 'Updated saved model ID to "' + altMatch + '". Send again to use it.',
                });
            } else {
                this.context.globalState.update('antigravity.model', '');
                this.post({ type: 'models', models: ids, modelLabels: labels, current: '' });
                const reason = originalErr ? originalErr.split(/\r?\n/)[0] : 'Model "' + bad + '" is not available on your agy CLI.';
                this.post({
                    type: 'error',
                    text: reason + ' Reset to Default.',
                });
            }
        });
    }

    private listModels(open = false, requestId?: string): void {
        const cli = this.resolveAgy();
        // Every path must answer: the picker opens on "Loading models…" and
        // waits for this reply. `reason` is what the empty state shows instead
        // of guessing between "no agy" and "no output".
        const empty = (reason: string) => {
            this.post({ type: 'models', models: [], modelLabels: {}, current: this.model, reason, open, requestId });
        };
        if (!cli) {
            empty('agy was not found. Set "antigravity.command" to its full path.');
            return;
        }
        let child: ChildProcess;
        let settled = false;
        try {
            child = spawn(cli, ['models'], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
        } catch {
            empty('Could not run "' + cli + ' models".');
            return;
        }
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill(); } catch { /* already gone */ }
            empty('"agy models" timed out after 10s.');
        }, 10000);
        let out = '';
        let err = '';
        child.stdout?.on('data', (b) => { out += b.toString('utf8'); });
        // agy narrates on stderr ("Fetching available models…"). Read it so the
        // pipe cannot fill and stall the child, and so a real failure is legible.
        child.stderr?.on('data', (b) => { err += b.toString('utf8'); });
        child.on('error', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            empty('Could not run "' + cli + ' models".');
        });
        child.on('close', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const parsed = parseModels(out);
            if (!parsed.length) {
                const last = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
                empty(last || '"agy models" returned nothing.');
                return;
            }
            const labels = modelLabelMap(parsed);
            this.modelLabels = labels;
            this.post({
                type: 'models',
                models: modelIds(parsed),
                modelLabels: labels,
                current: this.model,
                availability: this.availabilityService.getAvailabilityRecord(),
                open,
                requestId,
            });
        });
    }

    /** The name to show: the latest rename, else the panel's title, else the first prompt. */
    private async sessionTitle(id: string): Promise<string> {
        let agy = '';
        let agyRenamedAt = 0;
        try {
            const file = path.join(annotationsDir(), id + '.pbtxt');
            agy = parseAnnotationTitle(await fs.readFile(file, 'utf8'));
            agyRenamedAt = (await fs.stat(file)).mtimeMs;
        } catch { /* never renamed in agy */ }
        return pickTitle({
            panel: this.repository.getTitle(id),
            panelRenamedAt: this.repository.getRenamedAt(id),
            agy,
            agyRenamedAt,
        }) || this.conversationTitle(id);
    }

    private async resolveTranscriptFile(id: string, preferCompact = false): Promise<string | undefined> {
        const logsDir = path.join(brainDir(), id, '.system_generated', 'logs');
        const candidates = preferCompact
            ? [path.join(logsDir, 'transcript.jsonl'), path.join(logsDir, 'transcript_full.jsonl')]
            : [path.join(logsDir, 'transcript_full.jsonl'), path.join(logsDir, 'transcript.jsonl')];
        for (const candidate of candidates) {
            try {
                await fs.access(candidate);
                return candidate;
            } catch {
                /* try next */
            }
        }
        return undefined;
    }

    private async conversationTitle(id: string): Promise<string> {
        const cached = this.titleCache.get(id);
        if (cached) return cached;

        const file = await this.resolveTranscriptFile(id, true);
        if (!file) return '';

        const stream = createReadStream(file, { encoding: 'utf8' });
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        try {
            for await (const line of rl) {
                const title = extractTitleFromLine(line);
                if (title) {
                    this.titleCache.set(id, title);
                    return title;
                }
            }
        } catch {
            return '';
        } finally {
            rl.close();
            stream.destroy();
        }
        return '';
    }

    private async loadTranscript(id: string): Promise<ParsedTranscript | undefined> {
        const file = await this.resolveTranscriptFile(id, false);
        if (!file) return undefined;

        let mtimeMs = 0;
        try {
            mtimeMs = (await fs.stat(file)).mtimeMs;
        } catch {
            return undefined;
        }

        if (
            this.replayCache &&
            this.replayCache.id === id &&
            this.replayCache.file === file &&
            this.replayCache.mtimeMs === mtimeMs
        ) {
            return this.replayCache.parsed;
        }

        const acc = createTranscriptAccumulator();
        const stream = createReadStream(file, { encoding: 'utf8' });
        const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        try {
            for await (const line of rl) {
                acc.pushLine(line);
            }
        } catch {
            return undefined;
        } finally {
            rl.close();
            stream.destroy();
        }

        const parsed = acc.finish();
        this.replayCache = { id, file, mtimeMs, parsed };
        return parsed;
    }

    private adoptConversation(run: ActiveRun, id: string): void {
        if (!id || !this.isActive(run)) return;
        const known = this.conversationId === id;
        this.conversationId = id;
        this.started = true;
        // The summary is now part of this conversation's first prompt.
        this.compactSummary = '';
        // Every stream event carries the id. Only a conversation without a
        // title gets one, so resuming never renames it to the latest prompt.
        if (!known && run.prompt && !this.repository.getTitle(id)) {
            this.repository.setTitle(id, run.prompt.replace(/\s+/g, ' ').trim().slice(0, 60));
        }
        this.flushTurns(run);
    }

    private flushTurns(run: ActiveRun): void {
        const id = this.conversationId;
        if (!id || !run.pendingTurns.length) return;
        const turns = [...run.pendingTurns];
        run.pendingTurns = [];
        for (const t of turns) {
            this.repository.saveTurn(id, t.role as 'user' | 'assistant', t.text, run.prompt);
        }
    }

    private async replayConversation(id: string, beforeIndex?: number): Promise<void> {
        if (!id) return;

        const parsed = await this.loadTranscript(id);
        if (parsed && parsed.turns.length > 0) {
            const page = sliceReplayPage(parsed, beforeIndex, DEFAULT_REPLAY_PAGE_SIZE);
            if (beforeIndex !== undefined && page.turns.length === 0) return;
            const known = !!this.repository.getTitle(id);
            this.post({
                type: 'replay',
                id,
                turns: page.turns,
                full: page.full,
                origin: known ? 'panel' : 'terminal',
                hasMore: page.hasMore,
                startIndex: page.startIndex,
                totalTurns: page.totalTurns,
                prepend: beforeIndex !== undefined,
            });
            return;
        }

        if (beforeIndex !== undefined) return;
        const mine = this.repository.getSavedTurns(id);
        if (mine.length) {
            this.post({ type: 'replay', id, turns: mine, full: true });
        }
    }

    private async listSessions(requestId?: string, offset = 0, limit = 50, query = ''): Promise<void> {
        const files = await this.conversationFilesAsync();
        const found: { id: string; mtime: number }[] = [];
        for (const f of files) {
            try {
                const dbMtime = (await fs.stat(f)).mtimeMs;
                const walMtime = await fs.stat(f + '-wal').then((s) => s.mtimeMs).catch(() => 0);
                found.push({ id: path.basename(f).replace(/\.db$/, ''), mtime: Math.max(dbMtime, walMtime) });
            } catch {
                /* skip */
            }
        }
        found.sort((a, b) => b.mtime - a.mtime);
        const safeOffset = Math.max(0, Math.floor(offset));
        const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
        const titled = async (e: { id: string; mtime: number }) => (
            { ...e, title: await this.sessionTitle(e.id) || 'Untitled conversation' }
        );
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length) {
            // A search has to name every conversation before it can match any.
            const all = await Promise.all(found.map(titled));
            const hits = all.filter((e) => words.every((w) => e.title.toLowerCase().includes(w)));
            const slice = hits.slice(safeOffset, safeOffset + safeLimit);
            this.post({
                type: 'sessions',
                sessions: slice,
                current: this.conversationId,
                offset: safeOffset,
                total: hits.length,
                hasMore: safeOffset + slice.length < hits.length,
                requestId,
            });
            return;
        }
        // Titles only for the slice shown: each one can mean reading a transcript.
        const page = found.slice(safeOffset, safeOffset + safeLimit);
        const sessions = await Promise.all(page.map(titled));
        this.post({
            type: 'sessions',
            sessions,
            current: this.conversationId,
            offset: safeOffset,
            total: found.length,
            hasMore: safeOffset + page.length < found.length,
            requestId,
        });
    }

    private postModes(open?: unknown): void {
        this.post({
            type: 'modes',
            mode: this.mode,
            effort: this.effort,
            sandbox: this.sandbox,
            tools: this.tools,
            folders: this.extraWorkspaceDirs().length,
            orchestrator: {
                supported: supportsOrchestratorSettings(this.agyVersion),
                planner: this.orchestratorPlanner,
                executor: this.orchestratorExecutor,
                cliPlanner: this.cliOrchestratorDefaults.planner || '',
                cliExecutor: this.cliOrchestratorDefaults.executor || '',
            },
            open,
        });
    }

    private extraWorkspaceDirs(): string[] {
        const folders = vscode.workspace.workspaceFolders || [];
        return folders.slice(1).map((f) => f.uri.fsPath);
    }

    private async listSkills(requestId?: string): Promise<void> {
        const home = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || homedir();
        const root = path.join(home, '.agents', 'skills');
        const out: { name: string; description: string }[] = [];
        try {
            const dirs = await fs.readdir(root);
            for (const dir of dirs) {
                const file = path.join(root, dir, 'SKILL.md');
                if (!existsSync(file)) continue;
                const head = (await fs.readFile(file, 'utf8')).slice(0, 1500);
                const nameM = /^name:\s*(.+)$/m.exec(head);
                let desc = '';
                const descM = /^description:\s*(.*)$/m.exec(head);
                if (descM) {
                    desc = descM[1].trim();
                    if (!desc || desc === '>' || desc === '|') {
                        const after = head.slice(descM.index + descM[0].length);
                        const folded: string[] = [];
                        for (const line of after.split(/\r?\n/)) {
                            if (!/^\s+\S/.test(line)) break;
                            folded.push(line.trim());
                        }
                        desc = folded.join(' ');
                    }
                }
                out.push({
                    name: (nameM ? nameM[1] : dir).trim(),
                    description: desc.replace(/\s+/g, ' ').trim().slice(0, 90),
                });
            }
        } catch {
            /* no skills directory */
        }
        this.post({ type: 'skills', skills: out, requestId });
    }

    private async listMcp(requestId?: string): Promise<void> {
        const home = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || homedir();
        const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const candidates = [
            path.join(home, '.gemini', 'config', 'mcp_config.json'),
            wsFolder ? path.join(wsFolder, '.agents', 'mcp_config.json') : '',
            path.join(home, '.gemini', 'settings.json'),
        ].filter(Boolean);

        const outMap = new Map<string, string>();
        for (const file of candidates) {
            try {
                if (!existsSync(file)) continue;
                const cfg = JSON.parse(await fs.readFile(file, 'utf8'));
                const servers = cfg.mcpServers || (cfg.command || cfg.serverUrl || cfg.url ? { default: cfg } : {});
                for (const [name, def] of Object.entries<any>(servers)) {
                    if (outMap.has(name)) continue;
                    const detail = def?.command
                        ? String(def.command) + (def.args?.length ? ' ' + def.args.join(' ') : '')
                        : def?.serverUrl || def?.url || def?.httpUrl || '';
                    outMap.set(name, String(detail).slice(0, 70));
                }
            } catch {
                /* skip */
            }
        }
        const out = Array.from(outMap.entries()).map(([name, detail]) => ({ name, detail }));
        this.post({ type: 'mcp', servers: out, requestId });
    }

    private async scanMedia(text: string): Promise<void> {
        const webview = this.view?.webview;
        if (!webview) return;
        const seen = new Set<string>();
        const items: { src: string; name: string; kind: string; path: string }[] = [];

        const consider = async (raw: string, depth: number): Promise<void> => {
            if (items.length >= 8 || depth > 2) return;
            let p = String(raw || '').trim().replace(/[)\].,;:!?]+$/, '');
            if (/^file:\/\//i.test(p)) {
                try { p = vscode.Uri.parse(p).fsPath; } catch { return; }
            }
            if (!p || !path.isAbsolute(p)) return;
            p = path.normalize(p);
            if (seen.has(p)) return;
            seen.add(p);
            if (!existsSync(p)) return;

            const kind = IMAGE_EXT.test(p) ? 'image' : VIDEO_EXT.test(p) ? 'video' : '';
            if (kind) {
                items.push({
                    src: webview.asWebviewUri(vscode.Uri.file(p)).toString(),
                    name: path.basename(p),
                    kind,
                    path: p,
                });
                return;
            }
            if (!/\.md$/i.test(p)) return;
            let body = '';
            try { body = await fs.readFile(p, 'utf8'); } catch { return; }
            const re = /!\[[^\]]*\]\(([^)]+)\)/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(body))) { await consider(m[1], depth + 1); }
        };

        for (const u of (text.match(/file:\/\/\/\S+/gi) || [])) { await consider(u, 0); }
        const bare = text.replace(/file:\/\/\/\S+/gi, ' ');
        const re = /[A-Za-z]:[\\/][^"'<>()\n]*?\.(?:png|jpe?g|gif|webp|bmp|svg|mp4|webm|mov|m4v|md)(?=[\s"'<>)\]]|$)/gi;
        for (const u of (bare.match(re) || [])) { await consider(u, 0); }

        for (const p of await this.freshMediaAsync()) { await consider(p, 0); }

        if (items.length) this.post({ type: 'media', items });
    }

    private async freshMediaAsync(): Promise<string[]> {
        const since = this.runStartedAt;
        if (!since) return [];
        const root = brainDir();
        const found: { p: string; t: number }[] = [];

        const sweep = async (dir: string, depth: number): Promise<void> => {
            if (depth > 2 || found.length >= 40) return;
            let entries: vscode.FileType | any[] = [];
            try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
            for (const e of entries) {
                const full = path.join(dir, e.name);
                if (e.isDirectory()) {
                    if (e.name === '.system_generated') continue;
                    await sweep(full, depth + 1);
                    continue;
                }
                if (!IMAGE_EXT.test(e.name) && !VIDEO_EXT.test(e.name)) continue;
                try {
                    const st = await fs.stat(full);
                    if (st.mtimeMs >= since - 1000) found.push({ p: full, t: st.mtimeMs });
                } catch { /* vanished */ }
            }
        };

        await sweep(root, 0);
        return found.sort((a, b) => b.t - a.t).map((f) => f.p).slice(0, 8);
    }

    private async browseDir(rel: string, requestId?: string): Promise<void> {
        const folders = vscode.workspace.workspaceFolders || [];
        if (!folders.length) { this.post({ type: 'tree', dir: '', entries: [], requestId }); return; }
        const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (clean.split('/').includes('..')) { this.post({ type: 'tree', dir: '', entries: [], requestId }); return; }

        if (!clean && folders.length > 1) {
            this.post({
                type: 'tree',
                dir: '',
                entries: folders.map((f) => ({ name: f.name, dir: true, rel: f.name })),
                requestId,
            });
            return;
        }

        let root = folders[0].uri;
        let rest = clean;
        if (folders.length > 1) {
            const [head, ...tail] = clean.split('/');
            const match = folders.find((f) => f.name === head);
            if (!match) { this.post({ type: 'tree', dir: '', entries: [], requestId }); return; }
            root = match.uri;
            rest = tail.join('/');
        }
        const dir = rest ? vscode.Uri.joinPath(root, rest) : root;
        let raw: [string, vscode.FileType][] = [];
        try { raw = await vscode.workspace.fs.readDirectory(dir); } catch { /* unreadable */ }
        const SKIP = new Set(['node_modules', '.git', 'out', 'dist', 'build', '.vscode-test']);
        const entries = raw
            .filter(([n]) => !SKIP.has(n))
            .map(([n, t]) => ({
                name: n,
                dir: (t & vscode.FileType.Directory) !== 0,
                rel: clean ? clean + '/' + n : n,
            }))
            .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
            .slice(0, 300);
        this.post({ type: 'tree', dir: clean, entries, requestId });
    }

    private annotate<T extends { name: string; description: string }>(rows: T[]): T[] {
        const home = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || homedir();
        const skills = existsSync(path.join(home, '.agents', 'skills')) ? 1 : 0;
        const servers = existsSync(path.join(home, '.gemini', 'config', 'mcp_config.json')) ? 1 : 0;
        const plural = (n: number, one: string) => n + ' ' + one + (n === 1 ? '' : 's');
        return rows.map((r) => {
            if (r.name === '/skills') {
                return { ...r, description: skills ? plural(skills, 'skill') : 'installed skills' };
            }
            if (r.name === '/mcp') {
                return { ...r, description: servers ? plural(servers, 'server') : 'configured MCP' };
            }
            return r;
        });
    }

    private async findFiles(query: string, requestId?: string): Promise<void> {
        const q = query.replace(/^@/, '').trim();
        try {
            const uris = await vscode.workspace.findFiles(
                q ? `**/*${q}*` : '**/*',
                '**/{node_modules,.git,out,dist,build}/**',
                40
            );
            this.post({
                type: 'files',
                files: uris.map((u) => ({
                    rel: vscode.workspace.asRelativePath(u, false),
                    name: path.basename(u.fsPath),
                })),
                requestId,
            });
        } catch {
            this.post({ type: 'files', files: [], requestId });
        }
    }

    private listAgents(requestId?: string): void {
        const cli = this.resolveAgy();
        if (!cli) {
            this.post({ type: 'agents', agents: [], requestId });
            return;
        }
        let child: ChildProcess;
        let settled = false;
        try {
            child = spawn(cli, ['agents'], { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
        } catch {
            this.post({ type: 'agents', agents: [], requestId });
            return;
        }
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill(); } catch { /* already gone */ }
            this.post({ type: 'agents', agents: [], requestId });
        }, 10000);
        let out = '';
        child.stdout?.on('data', (b) => { out += b.toString('utf8'); });
        child.on('error', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.post({ type: 'agents', agents: [], requestId });
        });
        child.on('close', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const agents = out
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter((l) => l && !/^available agents/i.test(l));
            this.post({ type: 'agents', agents, requestId });
        });
    }

    private async conversationFilesAsync(): Promise<string[]> {
        const dir = conversationsDir();
        try {
            const entries = await fs.readdir(dir);
            return entries.filter((f) => f.endsWith('.db')).map((f) => path.join(dir, f));
        } catch {
            return [];
        }
    }

    private async captureTitle(run: ActiveRun, before: Set<string>, prompt: string, epoch: number): Promise<void> {
        // Called once the run is finalised, so isActive() is always false here.
        // What matters is that no newer run or reset has taken over.
        const stillOurs = () => epoch === this.epoch && !this.conversationId &&
            (!this.activeRun || this.activeRun === run);
        if (!stillOurs()) return;
        const fresh = (await this.conversationFilesAsync()).filter((f) => !before.has(f));
        if (fresh.length !== 1 || !stillOurs()) return;
        const id = path.basename(fresh[0]).replace(/\.db$/, '');
        this.conversationId = id;
        this.started = true;
        this.flushTurns(run);
        await this.repository.setTitle(id, prompt.replace(/\s+/g, ' ').trim().slice(0, 60));
    }

    resolveWebviewView(view: vscode.WebviewView): void {
        this.view = view;
        view.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this.context.extensionUri, 'media'),
                this.context.globalStorageUri,
                vscode.Uri.file(brainDir()),
                vscode.Uri.file(homedir()),
                ...(vscode.workspace.workspaceFolders || []).map((f) => f.uri),
            ],
        };
        view.webview.html = this.html(view.webview);
        view.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
        view.onDidDispose(() => {
            void this.killActiveRun();
            this.replayCache = undefined;
            if (this.installDetectionTimer) {
                clearInterval(this.installDetectionTimer);
                this.installDetectionTimer = undefined;
            }
            if (this.quotaChild) {
                try { this.quotaChild.kill(); } catch { /* best effort */ }
                this.quotaChild = undefined;
            }
        });
    }

    private async onMessage(msg: any): Promise<void> {
        if (!msg) return;
        const reqId = msg.requestId ? String(msg.requestId) : undefined;

        switch (msg.type) {
            case 'ready':
                {
                    const pkg = this.context.extension?.packageJSON || {};
                    this.post({
                        type: 'version',
                        version: pkg.version || '',
                        author: pkg.author?.name || pkg.publisher || '',
                    });
                }
                this.post({
                    type: 'slashCatalog',
                    commands: this.annotate(filterSlashCommands('/')),
                });
                this.probe();
                if (!this.toolsChosen) {
                    this.post({
                        type: 'toolsNotice',
                        text: 'Tool access is on, so agy can read files and run commands in ' +
                            'this workspace without asking each time. Turn it off in the ' +
                            '/ menu if you would rather it could not.',
                    });
                    this.context.globalState.update('antigravity.toolsChosen', true);
                }
                break;
            case 'connect':
                if (msg.type === 'connect') await this.killActiveRun();
                this.probe();
                break;
            case 'send':
                await this.run(String(msg.text || ''), {
                    display: msg.display ? String(msg.display) : undefined,
                });
                break;
            case 'compact':
                await this.compact(String(msg.instructions || ''));
                break;
            case 'init':
                await this.run(INIT_PROMPT, { display: '/init' });
                break;
            case 'review':
                await this.run(REVIEW_PROMPT + (msg.extra ? '\n\nFocus: ' + String(msg.extra) : ''), {
                    display: '/review' + (msg.extra ? ' ' + String(msg.extra) : ''),
                });
                break;
            case 'exportConversation':
                await this.exportConversation(String(msg.markdown || ''));
                break;
            case 'renameConversation':
                await this.renameConversation();
                break;
            case 'openSettings':
                await vscode.commands.executeCommand('workbench.action.openSettings', 'antigravity');
                break;
            case 'openMemory':
                await this.openMemory();
                break;
            case 'changelog':
                this.changelog();
                break;
            case 'stop':
                await this.killActiveRun();
                this.post({ type: 'done', stopped: true });
                break;
            case 'listModels':
                this.listModels(!!msg.open, reqId);
                break;
            case 'listSlash': {
                const q = String(msg.query || '');
                const bare = q.trim() === '' || q.trim() === '/';
                const all = filterSlashCommands(q);
                this.post({
                    type: 'slash',
                    query: q,
                    commands: this.annotate(bare ? all : all.slice(0, 12)),
                    requestId: reqId,
                });
                break;
            }
            case 'setModel': {
                const model = String(msg.model || '').trim();
                await this.context.globalState.update('antigravity.model', model);
                if (modelEncodesEffort(model)) {
                    // The model id carries the effort; back on Default, start over.
                    await this.context.globalState.update('antigravity.effort', undefined);
                }
                // No `models` field: the panel already holds the list it just
                // picked from, and echoing it back would drop the labels.
                this.post({ type: 'models', current: model, availability: this.availabilityService.getAvailabilityRecord() });
                this.postModes();
                break;
            }
            case 'refreshModelAvailability':
                this.listModels(false, reqId);
                break;
            case 'readQuota':
                this.readQuota();
                break;
            case 'listModes':
                if (msg.open) await this.refreshCliOrchestratorDefaults();
                this.postModes(msg.open);
                break;
            case 'setMode':
                await this.context.globalState.update('antigravity.mode', validateMode(String(msg.mode ?? '')));
                this.postModes();
                break;
            case 'setTools':
                await this.context.globalState.update('antigravity.tools', !!msg.on);
                await this.context.globalState.update('antigravity.toolsChosen', true);
                this.postModes();
                break;
            case 'setSandbox':
                await this.context.globalState.update('antigravity.sandbox', !!msg.on);
                this.postModes();
                break;
            case 'setEffort':
                await this.context.globalState.update('antigravity.effort', validateEffort(String(msg.effort ?? '')));
                this.postModes();
                break;
            case 'setOrchestrator': {
                const planner = validateModelId(String(msg.planner ?? ''));
                const executor = validateModelId(String(msg.executor ?? ''));
                const pLabel = planner ? String(msg.plannerLabel || this.modelLabels[planner] || '').trim() : '';
                const eLabel = executor ? String(msg.executorLabel || this.modelLabels[executor] || '').trim() : '';
                await this.context.globalState.update('antigravity.orchestratorPlanner', planner);
                await this.context.globalState.update('antigravity.orchestratorExecutor', executor);
                await this.context.globalState.update('antigravity.orchestratorPlannerLabel', pLabel);
                await this.context.globalState.update('antigravity.orchestratorExecutorLabel', eLabel);
                this.postModes();
                break;
            }
            case 'listMcp':
                await this.listMcp(reqId);
                break;
            case 'browse':
                await this.browseDir(String(msg.path || ''), reqId);
                break;
            case 'findFiles':
                await this.findFiles(String(msg.query || ''), reqId);
                break;
            case 'listSkills':
                await this.listSkills(reqId);
                break;
            case 'listAgents':
                this.listAgents(reqId);
                break;
            case 'listFolders':
                this.post({
                    type: 'folders',
                    folders: (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath),
                    requestId: reqId,
                });
                break;
            case 'listSessions':
                await this.listSessions(reqId, Number(msg.offset) || 0, 50, String(msg.query || ''));
                break;
            case 'renameSession': {
                const id = String(msg.id || '');
                const title = String(msg.title || '').replace(/\s+/g, ' ').trim();
                if (/^[\w-]+$/.test(id) && title) {
                    await this.repository.setTitle(id, title, true);
                    if (id === this.conversationId) this.post({ type: 'title', id, title: title.slice(0, 60) });
                }
                break;
            }
            case 'loadMoreHistory': {
                const id = validateSessionId(String(msg.id || ''));
                const before = Number(msg.beforeIndex);
                if (id && id === this.conversationId && Number.isInteger(before) && before > 0) {
                    await this.replayConversation(id, before);
                }
                break;
            }
            case 'resumeSession': {
                const id = validateSessionId(String(msg.id || ''));
                if (id) {
                    await this.resetTo(id);
                    await this.replayConversation(this.conversationId);
                }
                break;
            }
            case 'newSession':
                await this.resetTo('');
                break;
            case 'attach':
                await this.attach();
                break;
            case 'pasteImage':
                await this.savePastedImage(String(msg.data || ''), String(msg.ext || 'png'));
                break;
            case 'openRepo': {
                const url = String(this.context.extension?.packageJSON?.repository?.url || '')
                    .replace(/^git\+/, '')
                    .replace(/\.git$/, '');
                if (/^https:\/\//i.test(url)) {
                    vscode.env.openExternal(vscode.Uri.parse(url));
                }
                break;
            }
            case 'installAgy':
                this.openInstallerTerminal();
                break;
            case 'locateAgy':
                await this.locateAgy();
                break;
            case 'openPermissions':
                await this.openPermissions();
                break;
            case 'openFile':
                await this.openFileLink(String(msg.path || ''));
                break;
        }
    }

    private async attach(): Promise<void> {
        const picked = await vscode.window.showOpenDialog({
            canSelectMany: true,
            openLabel: 'Attach to Antigravity',
            filters: {
                'Images': ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'],
                'All files': ['*'],
            },
        });
        if (!picked || !picked.length) return;
        const refs = picked.map((u) => {
            const rel = vscode.workspace.asRelativePath(u, false);
            return '@' + (rel !== u.fsPath ? rel : u.fsPath);
        });
        this.post({ type: 'attached', refs });
    }

    private async savePastedImage(dataUrl: string, ext: string): Promise<void> {
        const m = /^data:image\/([a-z+]+);base64,(.+)$/i.exec(dataUrl);
        if (!m) {
            this.post({ type: 'pasteFailed', reason: 'clipboard did not contain an image' });
            return;
        }
        try {
            const safeExt = /^[a-z]{2,5}$/i.test(ext) ? ext.toLowerCase() : 'png';
            if (safeExt === 'svg') {
                this.post({ type: 'pasteFailed', reason: 'SVG images are not supported for paste attachments.' });
                return;
            }
            const buf = Buffer.from(m[2], 'base64');
            if (buf.length > 10 * 1024 * 1024) {
                this.post({ type: 'pasteFailed', reason: 'Pasted image exceeds 10MB limit.' });
                return;
            }
            const dir = path.join(this.context.globalStorageUri.fsPath, 'pasted');
            await fs.mkdir(dir, { recursive: true });
            const file = path.join(dir, `paste-${Date.now()}-${this.pasteSeq++}.${safeExt}`);
            await fs.writeFile(file, buf);
            this.post({
                type: 'pasted',
                path: file,
                src: this.view?.webview.asWebviewUri(vscode.Uri.file(file))?.toString() || '',
                name: path.basename(file),
            });
        } catch (e: any) {
            this.post({ type: 'pasteFailed', reason: String(e?.message || e) });
        }
    }

    private async openPermissions(): Promise<void> {
        const home = (IS_WIN ? process.env.USERPROFILE : process.env.HOME) || homedir();
        const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
        try {
            if (!existsSync(file)) {
                await fs.mkdir(path.dirname(file), { recursive: true });
                await fs.writeFile(file, '{\n}\n', 'utf8');
            }
            const doc = await vscode.workspace.openTextDocument(file);
            await vscode.window.showTextDocument(doc);
            vscode.window.showInformationMessage(
                'Add an allow-rule, e.g. "permissions": { "allow": ["command(git)"] }. ' +
                'Broad rules let agy run commands without asking — scope them to what you need.'
            );
        } catch (e: any) {
            vscode.window.showErrorMessage(`Antigravity: could not open settings.json — ${e?.message || e}`);
        }
    }

    private async openFileLink(rawPath: string): Promise<void> {
        let p = String(rawPath || '').trim();
        let line = 0;

        const lineM = /(?:#L?|:)(\d+)(?:-L?(\d+))?$/i.exec(p);
        if (lineM) {
            line = parseInt(lineM[1], 10) - 1;
            p = p.slice(0, lineM.index);
        }

        if (/^file:\/\//i.test(p)) {
            try { p = vscode.Uri.parse(p).fsPath; } catch { /* not a URI; leave it */ }
        }

        if (p && !path.isAbsolute(p)) {
            const hit = (vscode.workspace.workspaceFolders || [])
                .map((f) => path.join(f.uri.fsPath, p))
                .find((abs) => existsSync(abs));
            if (hit) p = hit;
        }
        if (!p || !existsSync(p)) return;

        try {
            if ((await fs.stat(p)).isDirectory()) {
                await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(p));
                return;
            }
            const doc = await vscode.workspace.openTextDocument(p);
            const editor = await vscode.window.showTextDocument(doc, { preview: true });
            if (line > 0 && line < doc.lineCount) {
                const pos = new vscode.Position(line, 0);
                editor.selection = new vscode.Selection(pos, pos);
                editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
            }
        } catch {
            /* best effort */
        }
    }

    private probe(): void {
        const cli = this.resolveAgy();
        if (!cli) {
            this.post({
                type: 'status',
                connected: false,
                notFound: true,
                detail: 'The Antigravity CLI (agy) is not installed, or is not on your PATH.',
            });
            return;
        }

        this.post({ type: 'status', connecting: true, path: cli });
        let out = '';
        let err = '';
        let settled = false;
        const finish = (payload: any) => {
            if (settled) return;
            settled = true;
            this.post(payload);
        };

        try {
            const child = spawn(cli, ['--version'], {
                shell: false,
                stdio: ['ignore', 'pipe', 'pipe'],
                env: process.env,
            });
            const timer = setTimeout(() => {
                try { child.kill(); } catch { /* ignore */ }
                finish({
                    type: 'status',
                    connected: false,
                    detail: 'agy did not respond to --version within 15s.',
                });
            }, 15000);

            child.stdout?.on('data', (b) => { out += b.toString('utf8'); });
            child.stderr?.on('data', (b) => { err += b.toString('utf8'); });
            child.on('error', (e) => {
                clearTimeout(timer);
                finish({ type: 'status', connected: false, detail: e.message });
            });
            child.on('close', (code) => {
                clearTimeout(timer);
                const version = (out.match(/\d+\.\d+\.\d+/) || [])[0] || out.trim().split('\n')[0];
                if (code === 0 && version) {
                    finish({ type: 'status', connected: true, version, path: cli });
                    this.agyVersion = version;
                    this.canReadQuota = supportsUsage(version);
                    void this.refreshCliOrchestratorDefaults().then(() => this.postModes());
                    this.readQuota();
                } else {
                    finish({
                        type: 'status',
                        connected: false,
                        detail: (err || out).trim().slice(0, 200) || `agy --version exited ${code}.`,
                    });
                }
            });
        } catch (e: any) {
            finish({ type: 'status', connected: false, detail: String(e?.message || e) });
        }
    }

    /** Ask agy what is left of the quota. Starts no conversation and costs none. */
    private readQuota(): void {
        const cli = this.resolveAgy();
        if (!cli || !this.canReadQuota || this.quotaChild) return;
        let child: ChildProcess;
        try {
            child = spawn(cli, ['usage', '--json'], { shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: process.env });
        } catch {
            return;
        }
        this.quotaChild = child;
        const timer = setTimeout(() => {
            try { child.kill(); } catch { /* already gone */ }
        }, 15000);
        const chunks: Buffer[] = [];
        child.stdout?.on('data', (b) => { chunks.push(b); });
        const finish = () => {
            if (this.quotaChild !== child) return;
            this.quotaChild = undefined;
            clearTimeout(timer);
            // No groups means signed out or offline: say "unknown" rather than
            // leave an old number on screen.
            this.post({ type: 'quota', groups: parseQuota(Buffer.concat(chunks).toString('utf8')) || [] });
        };
        child.on('error', finish);
        child.on('close', finish);
    }

    private onEvent(run: ActiveRun, ev: any): void {
        if (!this.isActive(run)) return;

        const cid = ev.init?.conversation_id || ev.step_update?.conversation_id ||
            ev.result?.conversation_id;
        if (cid) { this.adoptConversation(run, String(cid)); }

        if (ev.event === 'init') {
            this.post({
                type: 'init',
                tools: (ev.init?.tools || []).length,
                permissionMode: ev.init?.permission_mode || '',
            });
            return;
        }

        if (ev.event === 'step_update') {
            if (ev.step_update?.step_type === 'tool' &&
                String(ev.step_update?.state).toUpperCase() === 'ERROR') {
                run.toolDenied = true;
            }
            const s = ev.step_update || {};
            if (s.step_type === 'tool') {
                this.post({
                    type: 'tool',
                    index: s.step_index,
                    name: s.tool_name || 'tool',
                    state: s.state,
                    seconds: s.duration_seconds,
                });
            } else if (s.text_delta) {
                this.post({ type: 'chunk', text: s.text_delta });
            }
            if (s.usage) this.post({ type: 'usage', usage: s.usage });
            return;
        }

        if (ev.event === 'result') {
            const r = ev.result || {};
            if (r.usage) this.post({ type: 'usage', usage: r.usage, final: true });

            if (String(r.status).toUpperCase() === 'ERROR' && r.error) {
                const err = String(r.error);
                if (isQuotaOrRateLimitError(err)) {
                    const modelId = this.model || 'default';
                    const classified = classifyQuotaError(err, modelId);
                    this.availabilityService.setAvailability(modelId, classified);
                    this.post({
                        type: 'modelQuotaExhausted',
                        model: modelId,
                        availability: classified,
                    });
                    // Availability only. Sending `models: []` here emptied the
                    // very menu the quota banner tells you to pick from.
                    this.post({
                        type: 'models',
                        current: this.model,
                        availability: this.availabilityService.getAvailabilityRecord(),
                    });
                    this.post({ type: 'error', text: err.split(/\r?\n/)[0] });
                    run.reportedError = true;
                    return;
                }
                // Before the effort check: agy quotes both flags in this error
                // ('invalid model selection (--model "x" --effort "")'), so a
                // retired model looked like a bad effort and was never reset.
                if (/is not recognized|unknown model/i.test(err) && this.model) {
                    this.repairModel(this.model, err);
                } else if (/--effort|effort is not supported|conflicts with --effort/i.test(err)) {
                    // Retry only if an effort was set: clearing it is the only thing
                    // that changes, so without one the retry would fail forever.
                    const hadEffort = !!this.effort;
                    const chosen = !!this.context.globalState.get<string>('antigravity.effort');
                    this.context.globalState.update('antigravity.effort', '');
                    this.postModes();
                    if (hadEffort && run.prompt) {
                        // Our own default not fitting the model is not the user's error.
                        if (chosen) this.post({ type: 'error', text: err.split(/\r?\n/)[0] + ' (Retrying without --effort...)' });
                        this.run(run.input, run.opts);
                        return;
                    }
                    this.post({ type: 'error', text: err.split(/\r?\n/)[0] + ' (Effort reset to Default).' });
                } else if (/not available/i.test(err) && this.model) {
                    this.repairModel(this.model, err);
                } else {
                    this.post({ type: 'error', text: err.split(/\r?\n/)[0] });
                }
                run.reportedError = true;
                return;
            }

            const answer = String(r.response || '');
            this.post({ type: 'resultText', text: answer, status: r.status });
            run.assistantText = answer;
            run.pendingTurns.push({ role: 'assistant', text: answer });
            this.flushTurns(run);

            if (run.toolDenied && !this.tools) {
                this.post({
                    type: 'toolsDenied',
                    text: 'A tool was denied. Tool access is off, and agy cannot ask ' +
                        'for permission from a panel — so reading files and running ' +
                        'commands failed for this turn.',
                });
            }
            this.scanMedia(answer);
        }
    }

    private async run(prompt: string, opts: RunOptions = {}): Promise<void> {
        const text = prompt.trim();
        if (!text) return;
        await this.killActiveRun();
        this.runStartedAt = Date.now();

        const cli = this.resolveAgy();
        if (!cli) {
            this.post({
                type: 'error',
                text:
                    "Couldn't find the Antigravity CLI (agy). " +
                    "Install it using the button below, or select the existing executable.",
            });
            this.post({ type: 'done' });
            return;
        }

        const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || homedir();
        this.post({ type: 'start' });

        const args: string[] = [];
        if (this.conversationId) {
            args.push('--conversation', this.conversationId);
        } else if (this.started) {
            args.push('-c');
        }
        if (this.model) args.push('--model', this.model);
        if (this.mode) args.push('--mode', this.mode);
        if (this.effort && !modelEncodesEffort(this.model)) args.push('--effort', this.effort);
        const orchSettings = buildOrchestratorSettingsArg({
            model: this.model,
            planner: this.orchestratorPlanner,
            executor: this.orchestratorExecutor,
            plannerLabel: this.orchestratorPlannerLabel,
            executorLabel: this.orchestratorExecutorLabel,
            labels: this.modelLabels,
            agyVersion: this.agyVersion,
        });
        if (orchSettings) args.push('--settings', orchSettings);
        if (this.sandbox) args.push('--sandbox');
        if (this.tools) args.push('--dangerously-skip-permissions');
        for (const dir of this.extraWorkspaceDirs()) args.push('--add-dir', dir);

        const printTimeout = vscode.workspace
            .getConfiguration('antigravity')
            .get<string>('printTimeout', '300m')
            .trim();
        if (printTimeout && printTimeout !== '0') {
            args.push('--print-timeout', printTimeout);
        }
        args.push('--output-format', 'stream-json');
        // After /compact the next conversation starts from the summary. agy sees
        // it; the transcript and the title show only what the user typed.
        const sendText = this.compactSummary && !this.conversationId
            ? '<previous_conversation_summary>\n' + this.compactSummary +
              '\n</previous_conversation_summary>\n\nThis conversation continues ' +
              'from the summary above.\n\n' + text
            : text;
        args.push('-p', sendText);

        const before = new Set(this.conversationId ? [] : await this.conversationFilesAsync());
        const isFresh = !this.conversationId;
        const epoch = this.epoch;

        const child = spawn(cli, args, {
            cwd,
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: chatEnv(process.env, vscode.workspace.getConfiguration('antigravity').get('autoCompact', '100K')),
        });

        const run: ActiveRun = {
            id: this.nextRunId++,
            child,
            conversationIdAtStart: this.conversationId,
            epoch,
            prompt: opts.display || text,
            input: text,
            opts,
            assistantText: '',
            pendingTurns: [{ role: 'user', text: opts.display || text }],
            toolDenied: false,
            reportedError: false,
            finalised: false,
        };
        this.activeRun = run;
        this.started = true;

        let produced = false;
        let ndjson = '';
        let sawEvent = false;

        child.stdout?.on('data', (buf) => {
            if (!this.isActive(run)) return;
            const s = buf.toString('utf8');
            if (s.trim()) produced = true;
            ndjson += s;
            for (;;) {
                const nl = ndjson.indexOf('\n');
                if (nl < 0) break;
                const line = ndjson.slice(0, nl).trim();
                ndjson = ndjson.slice(nl + 1);
                if (!line) continue;
                let ev: any;
                try {
                    ev = JSON.parse(line);
                } catch {
                    if (this.isActive(run)) this.post({ type: 'chunk', text: line + '\n' });
                    continue;
                }
                sawEvent = true;
                this.onEvent(run, ev);
            }
        });

        let lastErr = '';
        child.stderr?.on('data', (buf) => {
            if (!this.isActive(run)) return;
            const s = buf.toString('utf8').trim();
            if (s) lastErr = s;
        });

        child.on('error', (err) => {
            if (!this.isActive(run)) return;
            run.finalised = true;
            if (this.activeRun === run) this.activeRun = undefined;
            this.post({ type: 'error', text: err.message });
            if (ndjson.trim() && !sawEvent) this.post({ type: 'chunk', text: ndjson });
            if (isFresh) this.captureTitle(run, before, text, epoch);
            this.post({ type: 'done' });
        });

        child.on('close', (code) => {
            if (!this.isActive(run)) return;

            // The last line may lack a newline. Parse it before finalising the
            // run, or onEvent sees an inactive run and drops the answer.
            const tail = ndjson.trim();
            ndjson = '';
            if (tail) {
                try { this.onEvent(run, JSON.parse(tail)); sawEvent = true; }
                catch { this.post({ type: 'chunk', text: tail + '\n' }); }
            }
            if (!this.isActive(run)) return;
            run.finalised = true;
            if (this.activeRun === run) this.activeRun = undefined;
            this.readQuota();

            if (run.reportedError) {
                this.post({ type: 'done' });
                return;
            }

            const denied = /auto-denied|no output produced/i.test(lastErr);
            if (denied && !produced) {
                this.post({
                    type: 'error',
                    text:
                        'agy produced no output: a tool needed a permission that ' +
                        'headless mode cannot ask about, so it was auto-denied. ' +
                        'This affects prompts that read files or run commands.',
                    needsPermission: true,
                });
            } else if (code && code !== 0) {
                const timedOut = /timeout waiting for response/i.test(lastErr);
                this.post({
                    type: 'error',
                    text: timedOut
                        ? 'The turn ran past its time limit before agy answered. A command it ' +
                          'started may not have exited (a dev server, a watch). Raise ' +
                          'antigravity.printTimeout, or make the command exit on its own.'
                        : (lastErr || `agy exited with code ${code}.`),
                });
            } else if (!produced) {
                this.post({
                    type: 'error',
                    text: lastErr || 'agy returned no output.',
                });
            }
            if (isFresh && !this.conversationId) {
                this.captureTitle(run, before, run.prompt, epoch);
            }
            if (opts.compact && !code && run.assistantText.trim()) {
                // Detach without 'resumed': the transcript and the summary stay
                // on screen, and the next prompt opens a fresh agy conversation.
                // Capped: the summary rides in argv, and Windows refuses a
                // command line past ~32K characters.
                this.compactSummary = run.assistantText.trim().slice(0, 24000);
                this.epoch++;
                this.conversationId = '';
                this.started = false;
                this.post({ type: 'compacted' });
            }
            this.post({ type: 'done' });
        });
    }

    private async compact(instructions: string): Promise<void> {
        if (!this.conversationId && !this.started) {
            this.post({ type: 'note', text: 'Nothing to compact yet.' });
            this.post({ type: 'done' });
            return;
        }
        const extra = instructions.trim();
        await this.run(COMPACT_PROMPT + (extra ? '\n\nAlso: ' + extra : ''), {
            display: '/compact' + (extra ? ' ' + extra : ''),
            compact: true,
        });
    }

    private async exportConversation(markdown: string): Promise<void> {
        if (!markdown.trim()) {
            this.post({ type: 'note', text: 'Nothing to export yet.' });
            return;
        }
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
        const target = await vscode.window.showSaveDialog({
            defaultUri: root ? vscode.Uri.joinPath(root, `antigravity-${stamp}.md`) : undefined,
            filters: { Markdown: ['md'] },
        });
        if (!target) return;
        await vscode.workspace.fs.writeFile(target, Buffer.from(markdown, 'utf8'));
        this.post({ type: 'note', text: 'Exported to ' + vscode.workspace.asRelativePath(target) });
    }

    private async renameConversation(): Promise<void> {
        if (!this.conversationId) {
            this.post({ type: 'note', text: 'Send a message first; there is no conversation to rename.' });
            return;
        }
        const title = await vscode.window.showInputBox({
            prompt: 'Rename conversation',
            value: await this.sessionTitle(this.conversationId),
        });
        if (!title || !title.trim()) return;
        await this.repository.setTitle(this.conversationId, title, true);
        this.post({ type: 'title', id: this.conversationId, title: title.trim().slice(0, 60) });
        this.post({ type: 'note', text: 'Renamed to "' + title.trim().slice(0, 60) + '"' });
    }

    /** agy reads AGENTS.md and GEMINI.md; open whichever the workspace has. */
    private async openMemory(): Promise<void> {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root) {
            this.post({ type: 'note', text: 'Open a folder first.' });
            return;
        }
        const found = ['AGENTS.md', 'GEMINI.md'].map((f) => path.join(root, f)).find((f) => existsSync(f));
        if (!found) {
            this.post({ type: 'note', text: 'No AGENTS.md or GEMINI.md in this workspace. Run /init to create one.' });
            return;
        }
        await vscode.window.showTextDocument(vscode.Uri.file(found));
    }

    private changelog(): void {
        const cli = this.resolveAgy();
        if (!cli) {
            this.post({ type: 'note', text: 'agy was not found.' });
            return;
        }
        let out = '';
        let child: ChildProcess;
        try {
            child = spawn(cli, ['changelog'], { shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: process.env });
        } catch {
            this.post({ type: 'note', text: 'Could not run "agy changelog".' });
            return;
        }
        const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 10000);
        child.stdout?.on('data', (b) => { out += b.toString('utf8'); });
        child.on('error', () => clearTimeout(timer));
        child.on('close', () => {
            clearTimeout(timer);
            // Latest release only; the full history is pages long.
            const latest = out.trim().split(/\n\s*\n(?=\d+\.\d+\.\d+:)/)[0] || '';
            this.post({ type: 'note', text: latest || 'agy changelog returned nothing.', markdown: true });
        });
    }

    private async locateAgy(): Promise<void> {
        const selected = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            openLabel: 'Use this Antigravity CLI',
            filters: IS_WIN
                ? { Executables: ['exe', 'cmd', 'bat'] }
                : undefined,
        });

        const uri = selected?.[0];
        if (!uri) return;

        await vscode.workspace
            .getConfiguration('antigravity')
            .update(
                'command',
                uri.fsPath,
                vscode.ConfigurationTarget.Global,
            );

        this.probe();
    }

    private installDetectionTimer?: NodeJS.Timeout;

    private openInstallerTerminal(): void {
        const terminal = IS_WIN
            ? vscode.window.createTerminal({
                  name: 'Install Antigravity CLI',
                  shellPath: 'powershell.exe',
                  shellArgs: ['-NoExit'],
                  isTransient: true,
              })
            : vscode.window.createTerminal({
                  name: 'Install Antigravity CLI',
                  isTransient: true,
              });

        terminal.show(true);

        terminal.sendText(
            IS_WIN
                ? 'irm https://antigravity.google/cli/install.ps1 | iex'
                : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
            true,
        );

        this.post({
            type: 'installing',
            text: 'Installing the Antigravity CLI in the terminal…',
        });

        this.startInstallDetection();
    }

    private startInstallDetection(): void {
        if (this.installDetectionTimer) {
            clearInterval(this.installDetectionTimer);
        }

        const deadline = Date.now() + 2 * 60_000;

        this.installDetectionTimer = setInterval(() => {
            const cli = this.resolveAgy();

            if (cli) {
                clearInterval(this.installDetectionTimer);
                this.installDetectionTimer = undefined;

                this.post({
                    type: 'installDetected',
                    path: cli,
                });

                this.probe();
                return;
            }

            if (Date.now() >= deadline) {
                clearInterval(this.installDetectionTimer);
                this.installDetectionTimer = undefined;

                this.post({
                    type: 'installPending',
                    text: 'Installation has not been detected yet. Check the terminal for details.',
                });
            }
        }, 2_000);
    }

    private resolveAgy(): string | undefined {
        const configured = vscode.workspace
            .getConfiguration('antigravity')
            .get<string>('command', '')
            .trim();

        if (configured && configured !== 'agy') {
            return existsSync(configured) ? configured : undefined;
        }

        const home = homedir();
        const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

        const candidates = IS_WIN
            ? [
                  path.join(localAppData, 'agy', 'bin', 'agy.exe'),
                  path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
                  path.join(localAppData, 'Antigravity', 'agy.exe'),
                  path.join(localAppData, 'Antigravity', 'agy.cmd'),
              ]
            : [
                  path.join(home, '.local', 'bin', 'agy'),
                  path.join(home, '.agy', 'bin', 'agy'),
              ];

        for (const candidate of candidates) {
            if (existsSync(candidate)) {
                return candidate;
            }
        }

        const names = IS_WIN ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];

        for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
            for (const name of names) {
                const candidate = path.join(directory, name);
                if (existsSync(candidate)) {
                    return candidate;
                }
            }
        }

        return undefined;
    }

    private post(msg: any): void {
        this.view?.webview.postMessage(msg);
    }

    private nonce(): string {
        let s = '';
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        for (let i = 0; i < 24; i++) s += chars[Math.floor(Math.random() * chars.length)];
        return s;
    }

    private html(webview: vscode.Webview): string {
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'agy');
        const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
        const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
        const mdjs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'markdown.js'));
        // Mermaid and KaTeX, loaded by the panel only when an answer needs them.
        const vendor = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'vendor')).toString() + '/';
        const n = this.nonce();
        const csp =
            `default-src 'none'; img-src ${webview.cspSource} data: file: vscode-resource:; ` +
            `style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${n}';`;
        return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${css}">
</head><body data-vendor="${vendor}">
<div class="statusbar">
  <button id="titleBtn" class="title-text" type="button" hidden><span class="title-inner"></span>
    <svg viewBox="0 0 16 16" class="title-edit" aria-hidden="true"><path d="M10.6 3.2l2.2 2.2-7.1 7.1-2.8.6.6-2.8z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg></button>
  <span class="grow"></span>
  <button id="historyBtn" class="chipbtn icon" type="button" title="Past conversations" aria-label="Past conversations">
    <svg viewBox="0 0 16 16" class="ico" aria-hidden="true"><path d="M8 3.5a4.5 4.5 0 1 0 4.35 5.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M8 5.2V8l2 1.2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/><path d="M12.5 3.2v2.6h-2.6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
  <button id="newBtn" class="chipbtn icon" type="button" title="New conversation" aria-label="New conversation">
    <svg viewBox="0 0 16 16" class="ico" aria-hidden="true"><path d="M8 3.6v8.8M3.6 8h8.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button>
</div>
<div id="pickerTop" class="picker picker-top" hidden></div>
<div class="log-region">
  <div id="log" class="log" tabindex="0"></div>
  <button id="jumpLatest" class="jump-latest" type="button" aria-label="Jump to latest activity" hidden>
    <svg viewBox="0 0 16 16" class="ico" aria-hidden="true">
      <path d="M8 3.2v8.6M4.6 8.5 8 11.9l3.4-3.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
    <span>New activity</span>
  </button>
</div>
<div id="picker" class="picker" hidden></div>
<form id="composer" class="composer">
  <div id="queue" class="queue" hidden></div>
  <div class="inputwrap">
    <div id="contextShelf" class="context-shelf" aria-label="Attached context" hidden></div>
    <textarea id="input" rows="1" placeholder="Ask Antigravity…" spellcheck="false"></textarea>
    <div class="tools">
      <button id="plusBtn" class="toolbtn" type="button" title="Attach a file or image">
        <svg viewBox="0 0 16 16" class="ico" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg></button>
      <button id="slashBtn" class="toolbtn" type="button" title="Commands">
        <svg viewBox="0 0 16 16" class="ico" aria-hidden="true"><path d="M10.4 2.9 5.6 13.1" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/></svg></button>
      <button id="quotaBtn" class="quotabtn" type="button" hidden>
        <svg viewBox="0 0 16 16" class="ring" aria-hidden="true"><circle cx="8" cy="8" r="6"/><circle id="quotaRing" class="left" cx="8" cy="8" r="6" pathLength="100" transform="rotate(-90 8 8)"/></svg><span id="quotaText"></span></button>
      <span class="grow"></span>
      <span id="usage" class="usage" hidden></span>
      <span id="modelBtn" class="modelchip" title="Model and effort (/model)">Default</span>
      <span id="modeBtn" class="modelchip modechip" title="Execution mode (/mode)">
        <svg viewBox="0 0 16 16" class="bolt" aria-hidden="true"><path d="M9 2 4 9h3.2L7 14l5-7H8.8L9 2z" fill="currentColor"/></svg><span id="modeText">Auto</span></span>
      <button id="micBtn" class="toolbtn micbtn" type="button" title="Dictate" hidden>
        <svg viewBox="0 0 16 16" class="ico" aria-hidden="true"><rect x="6" y="2.4" width="4" height="7" rx="2" fill="currentColor"/><path d="M4 7.6a4 4 0 0 0 8 0M8 11.6v2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg></button>
      <button id="send" class="sendbtn" type="submit" title="Send">
        <svg viewBox="0 0 16 16" class="ico" aria-hidden="true"><path d="M8 12.6V3.8M4.4 7.4 8 3.6l3.6 3.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
    </div>
  </div>
</form>
<script nonce="${n}" src="${mdjs}"></script>
<script nonce="${n}" src="${js}"></script>
</body></html>`;
    }
}

export type ModelAvailabilityStatus =
    | 'available'
    | 'low'
    | 'cooldown'
    | 'exhausted'
    | 'disabled'
    | 'unknown';

export interface ModelAvailability {
    modelId: string;
    status: ModelAvailabilityStatus;
    remainingFraction?: number;
    resetAt?: number;
    reason?: string;
    source: 'quota-refresh' | 'runtime-error' | 'cached';
    checkedAt: number;
}

const RESET_DURATION_RE = /(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?/i;

function parseDurationMs(text: string): number | undefined {
    const normalized = text.trim().toLowerCase();
    const match = normalized.match(RESET_DURATION_RE);
    if (!match) return undefined;
    const days = Number(match[1] || 0);
    const hours = Number(match[2] || 0);
    const minutes = Number(match[3] || 0);
    const seconds = Number(match[4] || 0);
    const duration = days * 86_400_000 + hours * 3_600_000 + minutes * 60_000 + seconds * 1_000;
    return duration > 0 ? duration : undefined;
}

function parseResetAtFromText(errorMsg: string): number | undefined {
    const messageMatch = errorMsg.match(/(?:quota will reset after|resets in|retry after|capacity on this model|individual quota reached)\s+([^.,\n]+)/i);
    if (!messageMatch) return undefined;
    const durationMs = parseDurationMs(messageMatch[1]);
    return durationMs ? Date.now() + durationMs : undefined;
}

function isQuotaOrRateLimitError(errText: string): boolean {
    const msgLower = errText.toLowerCase();
    return (
        msgLower.includes('exhausted your capacity') ||
        msgLower.includes('individual quota reached') ||
        msgLower.includes('quota will reset') ||
        msgLower.includes('resource_exhausted') ||
        msgLower.includes('rate limit') ||
        /\b(?:http|status|code|error)\W{0,3}429\b|\b429\W{0,3}too many requests/.test(msgLower)
    );
}

function classifyQuotaError(errorText: string, modelId: string): ModelAvailability {
    const msgLower = errorText.toLowerCase();
    const isExhausted =
        msgLower.includes('exhausted your capacity') ||
        msgLower.includes('individual quota reached') ||
        msgLower.includes('quota will reset') ||
        msgLower.includes('resource_exhausted');

    const resetAt = parseResetAtFromText(errorText);

    if (isExhausted) {
        return {
            modelId,
            status: 'exhausted',
            resetAt: resetAt || Date.now() + 2 * 3600 * 1000,
            reason: errorText,
            source: 'runtime-error',
            checkedAt: Date.now(),
        };
    }

    return {
        modelId,
        status: 'cooldown',
        resetAt: resetAt || Date.now() + 60 * 1000,
        reason: errorText,
        source: 'runtime-error',
        checkedAt: Date.now(),
    };
}

export class ModelAvailabilityService {
    private availabilityMap = new Map<string, ModelAvailability>();
    private refreshPromise?: Promise<Record<string, ModelAvailability>>;
    private generation = 0;

    public setAvailability(modelId: string, avail: ModelAvailability): void {
        if (!modelId) return;
        this.availabilityMap.set(modelId, avail);
    }

    public getAvailabilityRecord(): Record<string, ModelAvailability> {
        const out: Record<string, ModelAvailability> = {};
        const now = Date.now();
        for (const [k, v] of this.availabilityMap.entries()) {
            // A passed reset time means the entry is stale. Returning it made the
            // panel re-mark the model, hit the reset again and refresh every second.
            if (v.resetAt && v.resetAt <= now) {
                this.availabilityMap.delete(k);
                continue;
            }
            out[k] = v;
        }
        return out;
    }

    public async refresh(force = false): Promise<Record<string, ModelAvailability>> {
        if (this.refreshPromise && !force) {
            return this.refreshPromise;
        }

        const gen = ++this.generation;

        this.refreshPromise = this.performRefresh().then((res) => {
            if (gen !== this.generation) return {};
            return res;
        }).finally(() => {
            if (gen === this.generation) {
                this.refreshPromise = undefined;
            }
        });

        return this.refreshPromise;
    }

    private async performRefresh(): Promise<Record<string, ModelAvailability>> {
        return this.getAvailabilityRecord();
    }
}
