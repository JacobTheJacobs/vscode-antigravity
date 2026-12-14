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

/** First agy release exposing orchestrator planner/executor via `--settings`. */
const ORCHESTRATOR_SETTINGS_SINCE = [1, 5, 14];

export function supportsOrchestratorSettings(version: string): boolean {
    const m = /\d+\.\d+\.\d+/.exec(String(version || ''));
    if (!m) return false;
    const v = m[0].split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if (v[i] !== ORCHESTRATOR_SETTINGS_SINCE[i]) return v[i] > ORCHESTRATOR_SETTINGS_SINCE[i];
    }
    return true;
}

export function validateModelId(id: string): string {
    const s = String(id || '').trim();
    return s && !/\s/.test(s) ? s : '';
}

export interface OrchestratorOverrides {
    planner?: string;
    executor?: string;
}

/** Read-only parser for `~/.gemini/antigravity-cli/settings.json`'s `orchestrator` block. */
export function readOrchestratorDefaults(settingsJsonText: string): OrchestratorOverrides {
    const clean = String(settingsJsonText || '').replace(/^\uFEFF/, '').trim();
    if (!clean) return {};
    try {
        const parsed = JSON.parse(clean);
        const orch = parsed?.orchestrator;
        if (!orch || typeof orch !== 'object') return {};
        const planner = typeof orch.planner === 'string' ? orch.planner.trim() : '';
        const executor = typeof orch.executor === 'string' ? orch.executor.trim() : '';
        return {
            ...(planner ? { planner } : {}),
            ...(executor ? { executor } : {}),
        };
    } catch {
        return {};
    }
}

/** `agy` expects display labels (e.g. `"Gemini 4 Neon (Low)"`) under `settings.orchestrator`. */
export function resolveModelSettingValue(
    id: string,
    storedLabel: string,
    labels: Record<string, string>,
): string | undefined {
    const clean = id.trim();
    if (!clean) return undefined;
    return (labels[clean] || storedLabel || clean).trim() || undefined;
}

export interface BuildOrchestratorSettingsInput {
    model: string;
    planner: string;
    executor: string;
    plannerLabel?: string;
    executorLabel?: string;
    labels: Record<string, string>;
    agyVersion: string;
}

/** Build the `--settings` JSON string for Orchestrator turns, or undefined when not applicable. */
export function buildOrchestratorSettingsArg(input: BuildOrchestratorSettingsInput): string | undefined {
    if (!isOrchestratorModel(input.model)) return undefined;
    if (!supportsOrchestratorSettings(input.agyVersion)) return undefined;
    const planner = resolveModelSettingValue(input.planner, input.plannerLabel || '', input.labels);
    const executor = resolveModelSettingValue(input.executor, input.executorLabel || '', input.labels);
    if (!planner && !executor) return undefined;
    const orchestrator: OrchestratorOverrides = {};
    if (planner) orchestrator.planner = planner;
    if (executor) orchestrator.executor = executor;
    return JSON.stringify({ orchestrator });
}

