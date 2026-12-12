/**
 * The name a user gave a conversation in agy itself.
 *
 * `/rename` in the terminal writes annotations/<conversation id>.pbtxt, a
 * one-message text protobuf: title:"My \"quoted\" name". Only the title is
 * read; nothing is ever written to agy's store.
 */
const ESCAPES: Record<string, string> = { n: ' ', r: ' ', t: ' ', '"': '"', "'": "'", '\\': '\\' };

export function parseAnnotationTitle(text: string): string {
    const m = /(?:^|[\s;,])title\s*:\s*(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)')/.exec(text);
    if (!m) return '';
    const raw = m[1] ?? m[2] ?? '';
    // Text protobuf may write non-ASCII as octal bytes ("\303\251" is é), so
    // consecutive ones are decoded together as UTF-8.
    return raw
        .replace(/(?:\\[0-7]{3})+/g, (run) =>
            Buffer.from(run.split('\\').filter(Boolean).map((o) => parseInt(o, 8) & 255)).toString('utf8'))
        .replace(/\\([\s\S])/g, (_, c: string) => ESCAPES[c] ?? c)
        .replace(/\s+/g, ' ')
        .trim();
}

export interface TitleSources {
    /** Title the panel stored: the first prompt, or the name given here. */
    panel: string;
    /** When it was renamed in the panel; 0 if it never was. */
    panelRenamedAt: number;
    /** Title from agy's own /rename, and when that file was written. */
    agy: string;
    agyRenamedAt: number;
}

/** The latest rename wins, wherever it happened; otherwise the panel's title. */
export function pickTitle(s: TitleSources): string {
    if (s.agy && s.agyRenamedAt >= s.panelRenamedAt) return s.agy;
    return s.panel;
}
