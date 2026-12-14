/**
 * Pure parser and tail-first paginator for agy's JSONL transcript logs
 * (`transcript_full.jsonl` / `transcript.jsonl`).
 */

export type ReplayRole = 'user' | 'assistant' | 'tool' | 'error';

export interface ReplayTurn {
    role: ReplayRole;
    text: string;
}

export interface ParsedTranscript {
    turns: ReplayTurn[];
    /** False only for legacy transcripts containing PLANNER_RESPONSE tool calls with zero assistant content. */
    hasAssistantText: boolean;
    hasPlannerResponses: boolean;
}

export interface ReplayPage {
    turns: ReplayTurn[];
    totalTurns: number;
    startIndex: number;
    hasMore: boolean;
    full: boolean;
}

export const DEFAULT_REPLAY_PAGE_SIZE = 200;

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;
const COMPACT_WRAPPER_RE =
    /^<previous_conversation_summary>[\s\S]*?<\/previous_conversation_summary>\s*This conversation continues from the summary above\.\s*/;

function parseJsonRecord(line: string): Record<string, unknown> | undefined {
    const t = line.trim();
    if (!t.startsWith('{')) return undefined;
    let parsed: unknown;
    try {
        parsed = JSON.parse(t);
    } catch {
        return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
}

/** Extract the user's prompt text while preserving internal newlines. */
export function extractUserPrompt(rawContent: string): string {
    const m = USER_REQUEST_RE.exec(rawContent);
    const body = m ? m[1] : rawContent;
    return body.replace(COMPACT_WRAPPER_RE, '').trim();
}

/** Extract a single-line title from one JSONL line if it is a USER_INPUT record. */
export function extractTitleFromLine(line: string): string {
    const rec = parseJsonRecord(line);
    if (!rec || rec.type !== 'USER_INPUT' || typeof rec.content !== 'string') return '';
    const prompt = extractUserPrompt(rec.content);
    const one = prompt.replace(/\s+/g, ' ').trim();
    if (!one) return '';
    return one.length > 90 ? one.slice(0, 89) + '…' : one;
}

/** Find the first USER_INPUT title across an entire transcript stream. */
export function extractFirstUserTitle(lines: Iterable<string>): string {
    for (const line of lines) {
        const title = extractTitleFromLine(line);
        if (title) return title;
    }
    return '';
}

export interface TranscriptAccumulator {
    pushLine(line: string): void;
    finish(): ParsedTranscript;
}

/** Incrementally accumulate replay turns from JSONL lines without holding raw file text. */
export function createTranscriptAccumulator(): TranscriptAccumulator {
    const turns: ReplayTurn[] = [];
    let hasAssistantText = false;
    let hasPlannerResponses = false;

    return {
        pushLine(line: string): void {
            const rec = parseJsonRecord(line);
            if (!rec) return;

            if (rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
                const text = extractUserPrompt(rec.content);
                if (text) turns.push({ role: 'user', text });
                return;
            }

            if (rec.type === 'PLANNER_RESPONSE') {
                hasPlannerResponses = true;
                let emittedContent = false;
                if (typeof rec.content === 'string' && rec.content.trim()) {
                    turns.push({ role: 'assistant', text: rec.content.trim() });
                    hasAssistantText = true;
                    emittedContent = true;
                }
                if (Array.isArray(rec.tool_calls)) {
                    for (const call of rec.tool_calls) {
                        if (call && typeof call === 'object' && 'name' in call) {
                            const name = (call as { name: unknown }).name;
                            if (typeof name === 'string' && name) {
                                turns.push({ role: 'tool', text: name });
                            } else if (name != null && String(name)) {
                                turns.push({ role: 'tool', text: String(name) });
                            }
                        }
                    }
                }
                if (!emittedContent && typeof rec.error === 'string' && rec.error.trim()) {
                    turns.push({ role: 'error', text: rec.error.trim() });
                }
                return;
            }

            if (rec.type === 'ERROR_MESSAGE' && typeof rec.error === 'string' && rec.error.trim()) {
                turns.push({ role: 'error', text: rec.error.trim() });
            }
        },
        finish(): ParsedTranscript {
            return { turns, hasAssistantText, hasPlannerResponses };
        },
    };
}

/** Parse an iterable of JSONL transcript lines into replay turns. */
export function parseTranscriptLines(lines: Iterable<string>): ParsedTranscript {
    const acc = createTranscriptAccumulator();
    for (const line of lines) {
        acc.pushLine(line);
    }
    return acc.finish();
}

/** Return a tail-first slice of replay turns (`[startIndex, end)`). */
export function sliceReplayPage(
    parsed: ParsedTranscript,
    beforeIndex?: number,
    pageSize = DEFAULT_REPLAY_PAGE_SIZE,
): ReplayPage {
    const size = Math.max(1, Math.floor(pageSize));
    const totalTurns = parsed.turns.length;
    const end = beforeIndex === undefined
        ? totalTurns
        : Math.max(0, Math.min(Math.floor(beforeIndex), totalTurns));
    const startIndex = Math.max(0, end - size);
    const full = !parsed.hasPlannerResponses || parsed.hasAssistantText;
    return {
        turns: parsed.turns.slice(startIndex, end),
        totalTurns,
        startIndex,
        hasMore: startIndex > 0,
        full,
    };
}
