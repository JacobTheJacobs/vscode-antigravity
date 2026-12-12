/** What the panel does by default to make a quota last longer. */

/** Used until the user picks an effort; "Default" on the slider means agy's own. */
export const LEAN_EFFORT = 'medium';

const COMPACT_VAR = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';

/**
 * The environment for a chat turn, telling agy when to summarize a long chat.
 * Accepts what agy does: 100000, 100K, 0.5M or 80%. Anything else, such as
 * "off", leaves agy's own threshold, and a value the user exported wins.
 */
export function chatEnv(env: NodeJS.ProcessEnv, autoCompact: unknown): NodeJS.ProcessEnv {
    const v = String(autoCompact ?? '').trim();
    if (env[COMPACT_VAR] || !/^\d+(\.\d+)?[KM%]?$/i.test(v) || !parseFloat(v)) return env;
    return { ...env, [COMPACT_VAR]: v.toUpperCase() };
}
