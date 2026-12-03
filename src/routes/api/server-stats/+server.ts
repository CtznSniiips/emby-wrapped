import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parseRequestedTimeRange, timeRangeToString } from '$lib/server/stats';
import { getAuthSession } from '$lib/server/auth';
import { getOrComputeServerStats } from '$lib/server/serverStatsCache';

export type { ServerStats } from '$lib/server/serverStatsCache';

export const GET: RequestHandler = async ({ url, cookies }) => {
    const session = getAuthSession(cookies);
    if (!session) return json({ error: 'Unauthorized' }, { status: 401 });

    const periodParam = url.searchParams.get('period') || String(new Date().getFullYear() - 1);
    const timeRange = parseRequestedTimeRange(periodParam);
    if (!timeRange) return json({ error: 'Invalid period' }, { status: 400 });

    try {
        const stats = await getOrComputeServerStats(timeRangeToString(timeRange));
        return json(stats);
    } catch (e) {
        console.error('Error fetching server stats:', e);
        return json({ error: 'Failed to fetch server stats' }, { status: 500 });
    }
};
