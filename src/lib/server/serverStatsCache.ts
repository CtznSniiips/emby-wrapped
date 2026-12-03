import { emby, isEmbyItemId, type EmbyItem, type EmbyUser } from './emby';
import { tmdb } from './tmdb';
import { env } from '$env/dynamic/private';
import {
    parseTimeRange,
    timeRangeToString,
    calculateLookbackDays,
    matchesTimeRange,
    getAvailableTimeRanges,
    type TopItem,
    type MusicStats,
    type TimeRange
} from './stats';
import { getAllTracearrPlaybackActivity } from './tracearr';

export interface ServerStats {
    totalUsers: number;
    totalMinutes: number;
    totalMovies: number;
    totalEpisodes: number;
    peakMonth: number;
    monthlyMinutes: number[];
    topShows: TopItem[];
    topMovies: TopItem[];
    music: MusicStats;
    seerrRequests: {
        totalRequests: number;
        movieRequests: number;
        seriesRequests: number;
        requestsByUser: Array<{ name: string; count: number; movieRequests: number; seriesRequests: number }>;
    } | null;
    year: number;
    timeRangeLabel: string;
}

interface SeerrRequest {
    id: number;
    createdAt: string;
    type?: string;
    media?: {
        mediaType?: string;
    };
    requestedBy?: {
        id?: number;
        displayName?: string;
        username?: string;
    };
}

function getRequestCategory(request: SeerrRequest): 'movie' | 'series' | null {
    const normalizedType = request.type?.toLowerCase() || request.media?.mediaType?.toLowerCase();
    if (normalizedType === 'movie') return 'movie';
    if (normalizedType === 'tv' || normalizedType === 'series' || normalizedType === 'show') return 'series';
    return null;
}

interface SeerrRequestsResponse {
    results?: SeerrRequest[];
    pageInfo?: {
        pages?: number;
    };
}

async function fetchSeerrRequestStats(timeRange: TimeRange): Promise<ServerStats['seerrRequests']> {
    const seerrUrl = env.SEERR_URL?.trim();
    const seerrApiKey = env.SEERR_API_KEY?.trim();
    if (!seerrUrl || !seerrApiKey) return null;

    try {
        const normalizedUrl = seerrUrl.replace(/\/$/, '');
        const allRequests: SeerrRequest[] = [];

        const fetchSeerrPage = async (page: number): Promise<SeerrRequestsResponse> => {
            const skip = (page - 1) * 100;
            const response = await fetch(`${normalizedUrl}/api/v1/request?skip=${skip}&take=100`, {
                headers: {
                    'X-Api-Key': seerrApiKey,
                    'Content-Type': 'application/json'
                }
            });
            if (!response.ok) {
                throw new Error(`Failed to fetch Seerr requests: ${response.status}`);
            }
            return response.json();
        };

        // Fetch page 1 first to learn the real total page count, then fetch
        // the rest concurrently instead of one page at a time.
        const firstPage = await fetchSeerrPage(1);
        allRequests.push(...(firstPage.results || []));
        const totalPages = Math.max(firstPage.pageInfo?.pages || 1, 1);

        if (totalPages > 1) {
            const remainingPages = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
            const PARALLEL_BATCH = 8;
            for (let i = 0; i < remainingPages.length; i += PARALLEL_BATCH) {
                const batch = remainingPages.slice(i, i + PARALLEL_BATCH);
                const results = await Promise.all(batch.map(fetchSeerrPage));
                for (const data of results) allRequests.push(...(data.results || []));
            }
        }

        const requestsInTimeRange = allRequests.filter((request) =>
            matchesTimeRange(request.createdAt, timeRange)
        );

        const requestsByUserMap = new Map<string, { count: number; movieRequests: number; seriesRequests: number }>();
        let movieRequests = 0;
        let seriesRequests = 0;

        for (const request of requestsInTimeRange) {
            const user = request.requestedBy;
            const userName = user?.displayName || user?.username || 'Unknown User';
            const existing = requestsByUserMap.get(userName) || { count: 0, movieRequests: 0, seriesRequests: 0 };
            const category = getRequestCategory(request);

            existing.count += 1;
            if (category === 'movie') {
                existing.movieRequests += 1;
                movieRequests += 1;
            } else if (category === 'series') {
                existing.seriesRequests += 1;
                seriesRequests += 1;
            }

            requestsByUserMap.set(userName, existing);
        }

        const requestsByUser = [...requestsByUserMap.entries()]
            .map(([name, stats]) => ({
                name,
                count: stats.count,
                movieRequests: stats.movieRequests,
                seriesRequests: stats.seriesRequests
            }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

        return {
            totalRequests: requestsInTimeRange.length,
            movieRequests,
            seriesRequests,
            requestsByUser
        };
    } catch (e) {
        console.warn('Failed to fetch Seerr request stats:', e);
        return null;
    }
}

// ---------------------------------------------------------------------
// Per-month raw activity cache
//
// A completed month's playback activity can never change once it's over,
// so we cache the (already permission-filtered) raw items for each
// completed month indefinitely. When a "year" request comes in, only the
// current, still-in-progress month needs a fresh fetch — every earlier
// month is served straight from this cache, so we skip re-hitting
// Tracearr/Emby (and re-running permission filtering) for months that
// can't have changed.
// ---------------------------------------------------------------------

interface MonthPlaybackItem {
    date: string;
    duration: string;
    item_type: string;
    item_name: string;
    item_id: string | number;
}

const monthActivityCache = new Map<string, MonthPlaybackItem[]>();

function monthCacheKey(year: number, month: number): string {
    return `${year}-${month}`;
}

/** The series part of an episode's "Series - SxxExx - Title" display name. */
function tracearrSeriesName(itemName: string): string {
    return (itemName.split(' - ')[0] || itemName).trim();
}

function isCompletedMonth(year: number, month: number): boolean {
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;
    return year < currentYear || (year === currentYear && month < currentMonth);
}

/**
 * Fetch raw playback activity for the last `days` days (from every user),
 * applying the same permission filtering the old single-pass version did.
 * Returns a flat, un-partitioned list — callers slice it into months.
 */
async function fetchRawActivityWindow(
    users: EmbyUser[],
    filterUserId: string | undefined,
    fetchUserId: string | undefined,
    days: number
): Promise<MonthPlaybackItem[]> {
    const rawActivities: { activity: any[] }[] = [];
    const allItemIds = new Set<string>();

    if (emby.useTracearrHistory) {
        const userMap = new Map(users.map((user) => [user.Id, user.Name]));
        const allTracearrActivity = await getAllTracearrPlaybackActivity({
            tracearrUrl: emby.tracearrUrl,
            tracearrApiKey: emby.tracearrApiKey,
            users: userMap,
            days
        });

        for (const user of users) {
            const activity = allTracearrActivity.get(user.Id) ?? [];
            rawActivities.push({ activity });
            activity.forEach((item) => allItemIds.add(String(item.item_id)));
        }
    } else {
        // Fetch activities in parallel for Playback Reporting mode
        const BATCH_SIZE = 10;
        for (let i = 0; i < users.length; i += BATCH_SIZE) {
            const batch = users.slice(i, i + BATCH_SIZE);
            const batchResults = await Promise.allSettled(
                batch.map(async (user) => {
                    const activity = await emby.getUserPlaybackActivity(user.Id, days);
                    return { activity };
                })
            );

            for (const result of batchResults) {
                if (result.status === 'fulfilled') {
                    rawActivities.push(result.value);
                    result.value.activity.forEach((item) => allItemIds.add(String(item.item_id)));
                }
            }
        }
    }

    // Fetch item details using filter user (if set) for permission
    // filtering, in parallel batches of 50 IDs.
    const itemDetails = new Map<string, EmbyItem>();
    const itemIdList = [...allItemIds];

    if (itemIdList.length > 0 && fetchUserId) {
        try {
            const batches: string[][] = [];
            for (let i = 0; i < itemIdList.length; i += 50) {
                batches.push(itemIdList.slice(i, i + 50));
            }
            const batchResults = await Promise.allSettled(
                batches.map((batch) => emby.getItems(fetchUserId, batch))
            );
            for (const result of batchResults) {
                if (result.status === 'fulfilled') {
                    result.value.forEach((item) => itemDetails.set(item.Id, item));
                } else {
                    console.warn('Failed to fetch an item detail batch for server stats:', result.reason);
                }
            }
        } catch (e) {
            console.warn('Failed to fetch item details for server stats:', e);
        }
    }

    // Tracearr plays usually carry a pseudo item id (see pseudoItemId() in
    // tracearr.ts), so the id lookup above can't vouch for them. When
    // FILTER_USER_ID is set, check their titles instead — movies by title,
    // episodes by series name — searched as the filter user, so anything in a
    // library that user can't see is left out just like a Playback Reporting
    // play would be. A failed search throws (see findTitlesVisibleTo), which
    // keeps this window from being cached with plays wrongly dropped.
    let visibleMovies = new Map<string, EmbyItem>();
    let visibleSeries = new Map<string, EmbyItem>();
    if (filterUserId) {
        const movieTitles = new Set<string>();
        const seriesNames = new Set<string>();
        for (const { activity } of rawActivities) {
            for (const item of activity) {
                if (!item._fromTracearr || itemDetails.has(String(item.item_id))) continue;
                const itemType = item.item_type?.toLowerCase();
                if (itemType === 'movie') movieTitles.add(item.item_name);
                else if (itemType === 'episode') seriesNames.add(tracearrSeriesName(item.item_name));
            }
        }
        if (movieTitles.size > 0 || seriesNames.size > 0) {
            [visibleMovies, visibleSeries] = await Promise.all([
                emby.findTitlesVisibleTo(filterUserId, [...movieTitles], 'Movie'),
                emby.findTitlesVisibleTo(filterUserId, [...seriesNames], 'Series')
            ]);
        }
    }

    const isVisibleToFilterUser = (item: { item_id: string | number; item_type: string; item_name: string; _fromTracearr?: boolean }): boolean => {
        if (itemDetails.has(String(item.item_id))) return true;
        if (!item._fromTracearr) return false;
        const itemType = item.item_type?.toLowerCase();
        if (itemType === 'movie') return visibleMovies.has(item.item_name.trim().toLowerCase());
        if (itemType === 'episode') return visibleSeries.has(tracearrSeriesName(item.item_name).toLowerCase());
        // Live TV and anything else Tracearr reports isn't library content
        // that a title search could resolve, so it's kept as before.
        return true;
    };

    const items: MonthPlaybackItem[] = [];
    for (const { activity } of rawActivities) {
        for (const item of activity) {
            // Check permission / existence: with FILTER_USER_ID set, only
            // plays of items that user can see are counted.
            if (filterUserId && !isVisibleToFilterUser(item)) {
                continue;
            }
            items.push({
                date: item.date,
                duration: item.duration,
                item_type: item.item_type,
                item_name: item.item_name,
                item_id: item.item_id
            });
        }
    }

    return items;
}

/** Split a flat list of raw activity items into per-month buckets. */
function partitionByMonth(
    items: MonthPlaybackItem[],
    months: { year: number; month: number }[]
): Map<string, MonthPlaybackItem[]> {
    const buckets = new Map<string, MonthPlaybackItem[]>();
    for (const { year, month } of months) buckets.set(monthCacheKey(year, month), []);

    for (const item of items) {
        for (const { year, month } of months) {
            if (matchesTimeRange(item.date, { type: 'month', year, month })) {
                buckets.get(monthCacheKey(year, month))!.push(item);
                break; // an item belongs to exactly one month
            }
        }
    }

    return buckets;
}

/**
 * Gather all raw activity items needed to cover `neededMonths`, using the
 * month cache wherever possible and only hitting Tracearr/Emby for months
 * that are missing (in practice: just the current month, once the cache
 * is warm).
 */
async function gatherActivityForMonths(
    users: EmbyUser[],
    filterUserId: string | undefined,
    fetchUserId: string | undefined,
    neededMonths: { year: number; month: number }[]
): Promise<MonthPlaybackItem[]> {
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;

    const cachedBuckets = new Map<string, MonthPlaybackItem[]>();
    const missingMonths: { year: number; month: number }[] = [];

    for (const m of neededMonths) {
        const key = monthCacheKey(m.year, m.month);
        if (isCompletedMonth(m.year, m.month) && monthActivityCache.has(key)) {
            cachedBuckets.set(key, monthActivityCache.get(key)!);
        } else {
            missingMonths.push(m);
        }
    }

    let fetchedBuckets = new Map<string, MonthPlaybackItem[]>();

    if (missingMonths.length > 0) {
        const onlyCurrentMonthMissing =
            missingMonths.length === 1 &&
            missingMonths[0].year === currentYear &&
            missingMonths[0].month === currentMonth;

        // If the only gap is the current, in-progress month we only need a
        // small window since it began. Otherwise (cold cache, or several
        // months missing) fetch one window that covers every missing
        // month in a single request.
        const oldestMissing = missingMonths.reduce((a, b) =>
            a.year < b.year || (a.year === b.year && a.month < b.month) ? a : b
        );
        const days = onlyCurrentMonthMissing
            ? calculateLookbackDays({ type: 'month', year: currentYear, month: currentMonth })
            : calculateLookbackDays({ type: 'month', year: oldestMissing.year, month: oldestMissing.month });

        const rawItems = await fetchRawActivityWindow(users, filterUserId, fetchUserId, days);
        fetchedBuckets = partitionByMonth(rawItems, missingMonths);

        // Cache the buckets that represent completed months so future
        // requests don't need to re-fetch or re-filter them.
        for (const m of missingMonths) {
            if (isCompletedMonth(m.year, m.month)) {
                monthActivityCache.set(monthCacheKey(m.year, m.month), fetchedBuckets.get(monthCacheKey(m.year, m.month)) ?? []);
            }
        }
    }

    const allItems: MonthPlaybackItem[] = [];
    for (const m of neededMonths) {
        const key = monthCacheKey(m.year, m.month);
        const bucket = cachedBuckets.get(key) ?? fetchedBuckets.get(key) ?? [];
        allItems.push(...bucket);
    }

    return allItems;
}

// Cache for the final, assembled server stats response. Completed periods
// (past years/months) can't change, so they're cached indefinitely once
// computed. Only the current, in-progress period gets a short TTL since
// new plays keep coming in for it — and even then, gatherActivityForMonths
// above means recomputing it is cheap since only the current month needs
// a fresh fetch.
const cachedStatsMap = new Map<string, { stats: ServerStats; time: number }>();
const pendingStats = new Map<string, Promise<ServerStats>>();
const CURRENT_PERIOD_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/** Whether the given time range is still "in progress" (needs periodic re-fetching). */
export function isCurrentPeriod(timeRange: TimeRange): boolean {
    const now = new Date();
    return (
        timeRange.year === now.getFullYear() &&
        (timeRange.type === 'year' || timeRange.month === now.getMonth() + 1)
    );
}

/**
 * The set of period strings (e.g. "2025", "3-2026") that are fully in the
 * past and therefore safe to cache indefinitely / warm once at startup.
 */
export function getCompletedPeriods(): string[] {
    const now = new Date();
    const currentYear = now.getFullYear();
    return getAvailableTimeRanges()
        .map((opt) => opt.value)
        .filter((value) => value !== String(currentYear));
}

// Episode rows point at the episode, so the series has to be looked up. A few
// ids per show is enough to survive a row whose lookup comes back empty,
// without dragging a whole season's worth of ids into the request.
const EPISODE_PROBE_LIMIT = 5;

type TopShowCandidate = { name: string; episodeIds: Set<string> };
type TopMovieCandidate = { name: string; itemId?: string };

interface LibraryArt {
    url: string;
    year?: number;
}

/**
 * The library's own poster (and year) for the top items, keyed by
 * "<type>:<name>".
 *
 * This exists because TMDB is searched by *title*, and titles collide: a
 * library entry called 《老友记》 (Friends, 1994) matches TMDB's 《快乐老友记》
 * first, so the top-5 card renders an unrelated show. The library already holds
 * the right artwork, so prefer it and leave TMDB as the fallback — its year is
 * worth passing along too, since that is what makes the fallback pick the right
 * release when the library has no poster at all.
 *
 * Existence is checked server-wide (`lookupItems`) rather than through the
 * requesting user: the poster URL is server-level and renders no matter who is
 * asking, so a library the lookup user cannot browse — an adult folder, a
 * hidden collection — must not cost the card its artwork.
 *
 * Batched deliberately: one lookup covers every movie, one covers every
 * candidate episode/series id across all five shows, and one covers the
 * distinct series ids found by the second. Three requests for the whole board,
 * instead of a lookup plus a follow-up year lookup per show.
 */
async function resolveLibraryArt(
    shows: [string, TopShowCandidate][],
    movies: [string, TopMovieCandidate][]
): Promise<Map<string, LibraryArt>> {
    const art = new Map<string, LibraryArt>();

    // A movie row's item id is the movie itself, so one batched lookup gives
    // both the poster and the year.
    const movieIds = [
        ...new Set(
            movies
                .map(([, data]) => data.itemId)
                .filter((id): id is string => !!id && isEmbyItemId(id))
        )
    ];

    if (movieIds.length > 0) {
        try {
            const details = await emby.lookupItems(movieIds);
            const detailsById = new Map(details.map((item) => [item.Id, item]));
            for (const [, data] of movies) {
                // Only trust ids the library actually holds. An id's shape is
                // not enough: a pseudo id may be a plain integer that addresses
                // no item (or, on servers with short numeric ids, possibly an
                // unrelated one).
                const found = data.itemId ? detailsById.get(data.itemId) : undefined;
                if (!found) continue;
                art.set(`movie:${data.name}`, {
                    url: emby.getImageUrl(found.Id, 'Primary', 400),
                    year: found.ProductionYear
                });
            }
        } catch (e) {
            console.warn('Failed to resolve library posters for top movies:', e);
        }
    }

    const candidateIds = [
        ...new Set(shows.flatMap(([, data]) => [...data.episodeIds].filter(isEmbyItemId)))
    ];
    if (candidateIds.length === 0) return art;

    try {
        const items = await emby.lookupItems(candidateIds);
        const byId = new Map(items.map((item) => [item.Id, item]));

        // The playback plugin's item id is inconsistent: it usually points at
        // the episode (SeriesId then resolves the series), but for some shows it
        // already *is* the series. Prefer the episode route, since only that one
        // is guaranteed to describe a show.
        const seriesIdByShow = new Map<string, string>();
        for (const [, data] of shows) {
            const resolved = [...data.episodeIds]
                .map((id) => byId.get(id))
                .filter((item): item is EmbyItem => !!item);
            const viaEpisode = resolved.find((item) => item.SeriesId)?.SeriesId;
            const asSeries = resolved.find((item) => item.Type === 'Series');
            const seriesId = viaEpisode ?? asSeries?.Id;
            if (seriesId) seriesIdByShow.set(data.name, seriesId);
        }

        // The series — not the episode — holds the poster, and its year is the
        // one worth disambiguating a title search with (an episode's
        // ProductionYear is its own air date, so it would be misleading).
        const seriesIds = [...new Set(seriesIdByShow.values())];
        const seriesItems = await emby.lookupItems(seriesIds);
        const seriesById = new Map(seriesItems.map((item) => [item.Id, item]));

        for (const [name, seriesId] of seriesIdByShow) {
            art.set(`show:${name}`, {
                url: emby.getImageUrl(seriesId, 'Primary', 400),
                year: seriesById.get(seriesId)?.ProductionYear
            });
        }
    } catch (e) {
        console.warn('Failed to resolve library posters for top shows:', e);
    }

    return art;
}

async function computeServerStats(periodParam: string): Promise<ServerStats> {
    const timeRange = parseTimeRange(periodParam);

    const users = await emby.getUsers();
    const filterUserId = env.FILTER_USER_ID;
    const fetchUserId = filterUserId || (users.find((u) => u.Policy?.IsAdministrator)?.Id || users[0]?.Id);

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;

    // Figure out which (year, month) buckets this request needs, then
    // let gatherActivityForMonths serve completed ones from cache and
    // only fetch what's actually missing.
    const neededMonths: { year: number; month: number }[] =
        timeRange.type === 'month' && timeRange.month
            ? [{ year: timeRange.year, month: timeRange.month }]
            : Array.from(
                  { length: timeRange.year === currentYear ? currentMonth : 12 },
                  (_, i) => ({ year: timeRange.year, month: i + 1 })
              );

    const allItems = await gatherActivityForMonths(users, filterUserId, fetchUserId, neededMonths);

    // Aggregate stats
    let totalMinutes = 0;
    let totalMovies = 0;
    let totalEpisodes = 0;
    const monthlyMinutes = new Array(12).fill(0);
    const showMap = new Map<string, { name: string; minutes: number; count: number; episodeIds: Set<string> }>();
    const movieMap = new Map<string, { name: string; minutes: number; count: number; itemId?: string }>();

    // Music aggregation
    let musicTotalMinutes = 0;
    let musicTrackCount = 0;
    const artistMap = new Map<string, { minutes: number; count: number; trackId?: string }>();
    const trackMap = new Map<string, { name: string; artist: string; minutes: number; count: number; trackId: string }>();

    for (const item of allItems) {
        // Belt-and-suspenders: the per-month gathering above already
        // scopes items to the requested months, but re-check against
        // the full requested range in case of any edge cases.
        if (!matchesTimeRange(item.date, timeRange)) continue;

        const durationSeconds = parseInt(item.duration, 10) || 0;
        const minutes = Math.round(durationSeconds / 60);

        // Music
        const itemType = item.item_type?.toLowerCase();
        const trackId = String(item.item_id);
        if (itemType === 'audio' || itemType === 'musicalbum') {
            musicTotalMinutes += minutes;
            musicTrackCount++;

            // Extract artist
            const parts = item.item_name.split(' - ');
            const artist = parts.length > 1 ? parts[0].trim() : 'Unknown Artist';
            const trackName = parts.length > 1 ? parts.slice(1).join(' - ') : item.item_name;

            // Artist stats
            const existingArtist = artistMap.get(artist) || { minutes: 0, count: 0, trackId };
            existingArtist.minutes += minutes;
            existingArtist.count += 1;
            if (!existingArtist.trackId) existingArtist.trackId = trackId;
            artistMap.set(artist, existingArtist);

            // Track stats
            const trackKey = `${artist}|||${trackName}`;
            const existingTrack = trackMap.get(trackKey) || { name: trackName, artist, minutes: 0, count: 0, trackId };
            existingTrack.minutes += minutes;
            existingTrack.count += 1;
            trackMap.set(trackKey, existingTrack);
            continue;
        }

        totalMinutes += minutes;

        // Parse date for monthly breakdown
        const date = new Date(item.date);
        const month = date.getMonth();
        if (month >= 0 && month < 12) {
            monthlyMinutes[month] += minutes;
        }

        // Count by type
        if (itemType === 'movie') {
            totalMovies++;
            const name = item.item_name;
            const existing = movieMap.get(name) || { name, minutes: 0, count: 0 };
            existing.minutes += minutes;
            existing.count += 1;
            // Keep the library id so the card can use Emby's own poster instead
            // of a title search that may match a different film.
            if (!existing.itemId) existing.itemId = String(item.item_id);
            movieMap.set(name, existing);
        } else if (itemType === 'episode') {
            totalEpisodes++;
            const showName = item.item_name.split(' - ')[0] || item.item_name;
            const existing = showMap.get(showName) || { name: showName, minutes: 0, count: 0, episodeIds: new Set<string>() };
            existing.minutes += minutes;
            existing.count += 1;
            // The row points at the episode, but the poster hangs off the
            // series — hold on to a few ids to resolve the SeriesId later.
            if (existing.episodeIds.size < EPISODE_PROBE_LIMIT) existing.episodeIds.add(String(item.item_id));
            showMap.set(showName, existing);
        }
    }

    // Find peak month
    const peakMonth = monthlyMinutes.indexOf(Math.max(...monthlyMinutes));

    // The two top lists share one batched resolution of the library's own
    // artwork, so pick the candidates first and resolve afterwards.
    const topShowsRaw = [...showMap.entries()]
        .sort((a, b) => b[1].minutes - a[1].minutes)
        .slice(0, 5);

    const topMoviesRaw = [...movieMap.entries()]
        .sort((a, b) => b[1].minutes - a[1].minutes)
        .slice(0, 5);

    const libraryArt = await resolveLibraryArt(topShowsRaw, topMoviesRaw);

    const topShows: TopItem[] = await Promise.all(topShowsRaw.map(async ([id, data]) => {
        const art = libraryArt.get(`show:${data.name}`);
        const tmdbUrl = await tmdb.findPosterUrl(data.name, 'tv', art?.year);
        return {
            id: id.toLowerCase().replace(/\s+/g, '_'),
            name: data.name,
            // Emby first. TMDB is searched by title, and 《老友记》 (Friends,
            // 1994) matches 《快乐老友记》 before it matches the real thing.
            imageUrl: art?.url || tmdbUrl || '',
            tmdbImageUrl: tmdbUrl || undefined,
            minutes: Math.round(data.minutes),
            count: data.count
        };
    }));

    const topMovies: TopItem[] = await Promise.all(topMoviesRaw.map(async ([id, data]) => {
        const art = libraryArt.get(`movie:${data.name}`);
        const tmdbUrl = await tmdb.findPosterUrl(data.name, 'movie', art?.year);
        return {
            id: id.toLowerCase().replace(/\s+/g, '_'),
            name: data.name,
            imageUrl: art?.url || tmdbUrl || '',
            tmdbImageUrl: tmdbUrl || undefined,
            minutes: Math.round(data.minutes),
            count: data.count
        };
    }));

    // Get top music items and fetch their details
    const topArtistsRaw = [...artistMap.entries()]
        .sort((a, b) => b[1].minutes - a[1].minutes)
        .slice(0, 5);

    const topTracksRaw = [...trackMap.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);

    const musicItemIds = new Set<string>();
    topArtistsRaw.forEach(([_, stats]) => { if (stats.trackId) musicItemIds.add(stats.trackId); });
    topTracksRaw.forEach(stats => musicItemIds.add(stats.trackId));

    const musicItemDetails = new Map<string, EmbyItem>();
    if (musicItemIds.size > 0 && fetchUserId) {
        try {
            const items = await emby.getItems(fetchUserId, [...musicItemIds]);
            items.forEach(item => musicItemDetails.set(item.Id, item));
        } catch (e) {
            console.warn('Failed to fetch music item details for server stats:', e);
        }
    }

    // Finalize music stats
    const musicStats: MusicStats = {
        totalMinutes: musicTotalMinutes,
        trackCount: musicTrackCount,
        topArtists: topArtistsRaw.map(([name, stats]) => {
            const trackDetail = stats.trackId ? musicItemDetails.get(stats.trackId) : null;
            let imageUrl = '';
            if (trackDetail?.ArtistIds?.[0]) {
                imageUrl = emby.getImageUrl(trackDetail.ArtistIds[0], 'Primary', 400);
            } else {
                imageUrl = emby.getArtistImageUrl(name, 400);
            }
            return {
                name,
                minutes: Math.round(stats.minutes),
                count: stats.count,
                imageUrl
            };
        }),
        topAlbums: [],
        topTracks: topTracksRaw.map(t => ({
            name: t.name,
            artist: t.artist,
            minutes: Math.round(t.minutes),
            count: t.count,
            imageUrl: emby.getImageUrl(t.trackId, 'Primary', 400)
        }))
    };

    const seerrRequests = await fetchSeerrRequestStats(timeRange);

    return {
        totalUsers: users.length,
        totalMinutes,
        totalMovies,
        totalEpisodes,
        peakMonth,
        monthlyMinutes,
        topShows,
        topMovies,
        music: musicStats,
        seerrRequests,
        year: timeRange.year,
        timeRangeLabel: periodParam
    };
}

/**
 * Get server-wide stats for a period, serving from cache when possible.
 * Completed periods are cached indefinitely; the current, in-progress
 * period is refreshed after CURRENT_PERIOD_CACHE_TTL.
 *
 * `forceRefresh` bypasses a still-valid cache entry — used by the
 * scheduled background refresh so the current period is kept warm without
 * waiting for a real user request to hit an expired entry.
 */
export async function getOrComputeServerStats(periodParam: string, forceRefresh = false): Promise<ServerStats> {
    const timeRange = parseTimeRange(periodParam);
    const cacheKey = timeRangeToString(timeRange);
    const currentPeriod = isCurrentPeriod(timeRange);

    const cached = cachedStatsMap.get(cacheKey);
    if (!forceRefresh && cached && (!currentPeriod || Date.now() - cached.time < CURRENT_PERIOD_CACHE_TTL)) {
        return cached.stats;
    }

    // Requests that arrive while a period is being computed share the result
    let pending = pendingStats.get(cacheKey);
    if (!pending) {
        pending = computeServerStats(periodParam)
            .then((stats) => {
                cachedStatsMap.set(cacheKey, { stats, time: Date.now() });
                return stats;
            })
            .finally(() => pendingStats.delete(cacheKey));
        pendingStats.set(cacheKey, pending);
    }
    return pending;
}
