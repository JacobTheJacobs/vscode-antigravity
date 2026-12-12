/**
 * The account's quota, as `agy usage --json` reports it.
 *
 * The command answers without starting a conversation and costs no quota.
 */
export interface QuotaBucket {
    name: string;
    /** 0..1, absent when agy does not know or reports a count instead. */
    remaining?: number;
    /** Uses left, for buckets agy counts instead of measuring. */
    amount?: number;
    resetAt?: number;
}

export interface QuotaGroup {
    name: string;
    /** Names the models that share this quota. */
    description: string;
    buckets: QuotaBucket[];
}

/** First agy release with the `usage` subcommand. */
const USAGE_SINCE = [1, 5, 22];

export function supportsUsage(version: string): boolean {
    const v = (/\d+\.\d+\.\d+/.exec(version)?.[0] || '0.0.0').split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        if (v[i] !== USAGE_SINCE[i]) return v[i] > USAGE_SINCE[i];
    }
    return true;
}

const num = (x: unknown): number | undefined => {
    const n = typeof x === 'string' && x.trim() ? Number(x) : x;
    return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
};

/** The groups with at least one known limit; undefined if this is not a quota reply. */
export function parseQuota(text: string): QuotaGroup[] | undefined {
    let groups: any;
    try {
        groups = JSON.parse(text)?.command?.data?.groups;
    } catch {
        return undefined;
    }
    if (!Array.isArray(groups)) return undefined;
    return groups.map((g: any) => ({
        name: String(g?.name || 'Quota'),
        description: String(g?.description || ''),
        buckets: (Array.isArray(g?.buckets) ? g.buckets : []).map((b: any) => {
            const left = num(b?.remaining_fraction);
            const reset = Date.parse(String(b?.reset_time || ''));
            return {
                name: String(b?.name || 'Limit').replace(/\s+remaining$/i, ''),
                remaining: left === undefined ? undefined : Math.min(1, Math.max(0, left)),
                amount: num(b?.remaining_amount),
                resetAt: Number.isFinite(reset) ? reset : undefined,
            };
        }).filter((b: QuotaBucket) => b.remaining !== undefined || b.amount !== undefined),
    })).filter((g: QuotaGroup) => g.buckets.length > 0);
}
