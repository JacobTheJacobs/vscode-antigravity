export interface ParsedModel {
    id: string;
    label: string;
}

/**
 * `agy models` prints two tab-separated columns: the id agy accepts after
 * `--model`, then the name it shows humans.
 *
 *     gemini-3.6-flash-high<TAB>Gemini 3.6 Flash (High)
 *
 * The label column is newer than this extension. The old header filter dropped
 * every line containing whitespace — a tab is whitespace, so the whole list
 * vanished and the picker said "No models available". Split the columns instead:
 * the id is what we spawn with, the label is what we paint.
 */
export function parseModels(output: string): ParsedModel[] {
    return output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .map((line) => line.replace(/^[-*•]\s*/, ''))
        .filter((line) => line.length > 0)
        .filter((line) => !/^available models:?$/i.test(line))
        .map((line) => {
            // Tab first; two-or-more spaces is the fallback for a column layout
            // padded with spaces. A single space never splits — it would cut a
            // one-column line in half.
            const split = /\t|\s{2,}/.exec(line);
            const id = split ? line.slice(0, split.index).trim() : line;
            const label = split ? line.slice(split.index + split[0].length).trim() : '';
            return { id, label };
        })
        .filter((m) => m.id.length > 0 && !/\s/.test(m.id));
}

/** Ids alone, for the paths that only care what to pass to `--model`. */
export function modelIds(models: ParsedModel[]): string[] {
    return models.map((m) => m.id);
}

/** Id-to-name map for the panel; ids without a name are simply absent. */
export function modelLabelMap(models: ParsedModel[]): Record<string, string> {
    const map: Record<string, string> = {};
    for (const m of models) {
        if (m.label) map[m.id] = m.label;
    }
    return map;
}

/** Whether a model id or label selects Orchestrator mode (`--effort` is invalid for it). */
export function isOrchestratorModel(model: string): boolean {
    const m = String(model || '').trim();
    if (!m) return false;
    return /(?:^|-)orchestrator(?:$|-)/i.test(m) || /^orchestrator(?:\s*\(|$)/i.test(m);
}

/** Models that manage their own reasoning level and reject `--effort`. */
export function modelEncodesEffort(model: string): boolean {
    const m = String(model || '').trim();
    if (!m) return false;
    return (
        isOrchestratorModel(m) ||
        /\((?:low|medium|high|xhigh|max|thinking)\)$/i.test(m) ||
        /-(?:low|medium|high|xhigh|max|thinking)$/i.test(m) ||
        /^claude-/i.test(m) ||
        /^gpt-/i.test(m)
    );
}
