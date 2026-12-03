import { env } from '$env/dynamic/private';
import { getTracearrUserPlaybackActivity } from './tracearr';
import { embyImagePath } from '$lib/utils/imageUrl';

export interface EmbyUser {
    Id: string;
    Name: string;
    ServerId: string;
    HasPassword: boolean;
    HasConfiguredPassword: boolean;
    HasConfiguredEasyPassword: boolean;
    EnableAutoLogin: boolean;
    LastLoginDate?: string;
    LastActivityDate?: string;
    Policy?: {
        IsAdministrator: boolean;
        IsHidden: boolean;
        IsDisabled: boolean;
    };
    PrimaryImageTag?: string;
}

export interface PlaybackActivity {
    date: string;
    time: string;
    user_id: string;
    item_name: string;
    item_id: number | string;
    item_type: string;
    duration: string;  // seconds as string
    remote_address?: string;
    user_name: string;
    user_has_image?: boolean;
    client?: string;
    client_name?: string;
    device?: string;
    device_name?: string;
    app?: string;
    app_name?: string;
    _fromTracearr?: boolean;
    [key: string]: string | number | boolean | undefined;
}

/**
 * Whether a value can be addressed as an Emby item id.
 *
 * Ids are normally 32-char hex, but older servers also hand out short numeric
 * ones (this library's series are e.g. "174698"). Anything else — in practice a
 * title-derived slug — cannot be looked up, which is what decides whether the
 * library's own poster can be trusted for that item.
 *
 * Callers on both the server-stats and per-user paths depend on this, so it
 * lives here rather than being duplicated (and drifting) in each of them.
 */
export function isEmbyItemId(id: string): boolean {
    return /^(?:[0-9a-f]{32}|\d+)$/i.test(id);
}

type RawPlaybackActivity = Record<string, string | number | boolean | undefined>;
type RawBreakdownRecord = Record<string, string | number | boolean | undefined>;

export interface DeviceBreakdownEntry {
    name: string;
    minutes: number;
    count: number;
}

/**
 * Pure device-bucketing logic for Tracearr-sourced activity, extracted so
 * callers that have already fetched a PlaybackActivity[] (e.g. stats.ts's
 * aggregateUserStats, which now fetches activity via the per-user month
 * cache in userActivityCache.ts) can derive a device breakdown from it
 * directly instead of calling getDeviceNameBreakdown, which would otherwise
 * fetch playback history a second time.
 */
export function buildDeviceBreakdownFromActivity(activity: PlaybackActivity[]): DeviceBreakdownEntry[] {
    const byDevice = new Map<string, DeviceBreakdownEntry>();

    for (const row of activity) {
        const name = row.device_name || row.device || row.client_name || row.client || row.app_name || row.app || 'Unknown Device';
        const minutes = Math.max(0, Number(row.duration || '0')) / 60;
        const current = byDevice.get(name) || { name, minutes: 0, count: 0 };
        current.minutes += minutes;
        current.count += 1;
        byDevice.set(name, current);
    }

    return [...byDevice.values()]
        .filter((row) => row.minutes > 0)
        .sort((a, b) => b.minutes - a.minutes);
}

function readFirstString(record: RawPlaybackActivity, keys: string[]): string {
    for (const key of keys) {
        const value = record[key];
        if (value === undefined || value === null) continue;
        const str = String(value).trim();
        if (str.length > 0) return str;
    }
    return '';
}

function normalizePlaybackActivityRecord(record: RawPlaybackActivity): PlaybackActivity {
    const normalized: PlaybackActivity = {
        date: readFirstString(record, ['date', 'Date']),
        time: readFirstString(record, ['time', 'Time']),
        user_id: readFirstString(record, ['user_id', 'UserId']),
        item_name: readFirstString(record, ['item_name', 'ItemName']),
        item_id: Number(readFirstString(record, ['item_id', 'ItemId']) || '0'),
        item_type: readFirstString(record, ['item_type', 'ItemType']),
        duration: readFirstString(record, ['duration', 'PlayDuration', 'Duration']),
        remote_address: readFirstString(record, ['remote_address', 'RemoteAddress']) || undefined,
        user_name: readFirstString(record, ['user_name', 'UserName']),
        user_has_image: readFirstString(record, ['user_has_image', 'UserPrimaryImageTag']) !== '',
        client: readFirstString(record, ['client', 'Client']) || undefined,
        client_name: readFirstString(record, ['client_name', 'ClientName']) || undefined,
        device: readFirstString(record, ['device', 'Device']) || undefined,
        device_name: readFirstString(record, ['device_name', 'DeviceName']) || undefined,
        app: readFirstString(record, ['app', 'ApplicationName']) || undefined,
        app_name: readFirstString(record, ['app_name', 'AppName']) || undefined
    };

    return {
        ...record,
        ...normalized
    };
}


export interface EmbyItem {
    Id: string;
    Name: string;
    Type: string;
    SeriesName?: string;
    SeasonName?: string;
    IndexNumber?: number;
    ParentIndexNumber?: number;
    ProductionYear?: number;
    PremiereDate?: string;
    Genres?: string[];
    Studios?: { Name: string }[];
    People?: { Name: string; Type: string; Role?: string }[];
    CommunityRating?: number;
    OfficialRating?: string;
    RunTimeTicks?: number;
    ImageTags?: {
        Primary?: string;
        Backdrop?: string;
    };
    BackdropImageTags?: string[];
    SeriesId?: string;
    SeriesPrimaryImageTag?: string;
    ArtistIds?: string[];
    AlbumArtistIds?: string[];
    AlbumId?: string;
    AlbumPrimaryImageTag?: string;
}

// Short-lived cache for getUserPlaybackActivity, keyed by userId+days+source.
// aggregateUserStats calls this once directly and once more indirectly via
// getDeviceNameBreakdown (same userId, same days) for every single user it
// processes. Under Tracearr, each call re-fetches and paginates through the
// *entire* history for the date range just to filter it down client-side, so
// without this the two calls double every user's Tracearr load - and with
// cache warmup now calling this for every user x every period back-to-back,
// that doubling turned into a burst large enough to 500 Tracearr outright.
// Caches the in-flight promise too, so two calls arriving before the first
// one resolves share it instead of firing a second request.
const PLAYBACK_ACTIVITY_DEDUPE_TTL_MS = 60 * 1000;
const playbackActivityDedupeCache = new Map<string, { promise: Promise<PlaybackActivity[]>; time: number }>();

class EmbyClient {
    get tracearrUrl(): string {
        return (env.TRACEARR_URL || '').trim().replace(/\/$/, '');
    }

    get tracearrApiKey(): string {
        return (env.TRACEARR_API_KEY || '').trim();
    }

    get useTracearrHistory(): boolean {
        return Boolean(this.tracearrUrl && this.tracearrApiKey);
    }

    private get baseUrl(): string {
        const configured =
            env.EMBY_URL || env.EMBY_SERVER_URL; // EMBY_SERVER_URL kept for backwards compatibility

        if (!configured) {
            throw new Error('Missing required environment variable: EMBY_URL (or legacy EMBY_SERVER_URL)');
        }

        return configured.replace(/\/$/, '');
    }

    private get apiKey(): string {
        return env.EMBY_API_KEY || '';
    }

    private async fetch<T>(endpoint: string, params: Record<string, string> = {}): Promise<T> {
        const url = new URL(`${this.baseUrl}${endpoint}`);
        url.searchParams.set('api_key', this.apiKey);

        for (const [key, value] of Object.entries(params)) {
            url.searchParams.set(key, value);
        }

        const response = await fetch(url.toString(), {
            headers: {
                'Accept': 'application/json'
            }
        });

        if (!response.ok) {
            throw new Error(`Emby API error: ${response.status} ${response.statusText}`);
        }

        return response.json();
    }

    private async post<T>(endpoint: string, body: Record<string, string>): Promise<T> {
        const url = new URL(`${this.baseUrl}${endpoint}`);

        if (this.apiKey) {
            url.searchParams.set('api_key', this.apiKey);
        }

        const response = await fetch(url.toString(), {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            throw new Error(`Emby API error: ${response.status} ${response.statusText}`);
        }

        return response.json();
    }

    /**
     * Get all users from the Emby server
     */
    async getUsers(): Promise<EmbyUser[]> {
        return this.fetch<EmbyUser[]>('/Users');
    }

    /**
     * Find a user by username (case-insensitive)
     */
    async findUserByName(username: string): Promise<EmbyUser | null> {
        const users = await this.getUsers();
        return users.find(u => u.Name.toLowerCase() === username.toLowerCase()) || null;
    }

    async authenticateUser(username: string, password: string): Promise<EmbyUser | null> {
        interface AuthResponse {
            User?: EmbyUser;
        }

        try {
            const response = await this.post<AuthResponse>('/Users/AuthenticateByName', {
                Username: username,
                Pw: password
            });

            return response.User || null;
        } catch (e) {
            // Wrong password or disabled account, as opposed to Emby being down
            if (e instanceof Error && /^Emby API error: (401|403) /.test(e.message)) return null;
            throw e;
        }
    }

    /**
     * Get playback activity for a specific user from the Playback Reporting plugin
     */
    async getUserPlaybackActivity(userId: string, days: number = 365): Promise<PlaybackActivity[]> {
        const dedupeKey = `${this.useTracearrHistory ? 'tracearr' : 'reporting'}:${userId}:${days}`;
        const cached = playbackActivityDedupeCache.get(dedupeKey);
        if (cached && Date.now() - cached.time < PLAYBACK_ACTIVITY_DEDUPE_TTL_MS) {
            return cached.promise;
        }

        const fetchPromise = this.fetchUserPlaybackActivityUncached(userId, days);
        playbackActivityDedupeCache.set(dedupeKey, { promise: fetchPromise, time: Date.now() });

        try {
            return await fetchPromise;
        } catch (e) {
            // Don't let a failed fetch poison the cache for the next caller.
            playbackActivityDedupeCache.delete(dedupeKey);
            throw e;
        }
    }

    private async fetchUserPlaybackActivityUncached(userId: string, days: number): Promise<PlaybackActivity[]> {
        if (this.useTracearrHistory) {
            const users = await this.getUsers();
            const requestedUser = users.find((user) => user.Id === userId);
            const userName = requestedUser?.Name;
            if (!userName) return [];

            const tracearrActivity = await getTracearrUserPlaybackActivity({
                tracearrUrl: this.tracearrUrl,
                tracearrApiKey: this.tracearrApiKey,
                userId,
                username: userName,
                days
            });
            return tracearrActivity;
        }

        const activity = await this.fetch<RawPlaybackActivity[]>('/user_usage_stats/UserPlaylist', {
            user_id: userId,
            days: days.toString()
        });

        return activity.map((record) => normalizePlaybackActivityRecord(record));
    }

    /**
     * Get device-name breakdown directly from Playback Reporting plugin.
     * This endpoint is more reliable than per-event device fields on some plugin versions.
     */
    async getDeviceNameBreakdown(userId: string, days: number): Promise<DeviceBreakdownEntry[]> {
        if (this.useTracearrHistory) {
            const activity = await this.getUserPlaybackActivity(userId, days);
            return buildDeviceBreakdownFromActivity(activity);
        }

        const report = await this.fetch<RawBreakdownRecord[]>('/user_usage_stats/DeviceName/BreakdownReport', {
            user_id: userId,
            days: String(days)
        });

        const readNumber = (record: RawBreakdownRecord, keys: string[]): number => {
            const raw = readFirstString(record, keys);
            const parsed = Number(raw);
            return Number.isFinite(parsed) ? parsed : 0;
        };

        return report
            .map((record): DeviceBreakdownEntry => {
                const name = readFirstString(record, [
                    'name',
                    'Name',
                    'device_name',
                    'DeviceName',
                    'label',
                    'Label',
                    'ReportName'
                ]);
                const durationSeconds = readNumber(record, [
                    'duration',
                    'Duration',
                    'TotalDuration',
                    'PlayDuration',
                    'TotalPlayDuration',
                    'time',
                    'Time'
                ]);
                const count = Math.round(readNumber(record, ['count', 'Count', 'PlaybackCount', 'Plays', 'Items']));

                return {
                    name,
                    minutes: durationSeconds / 60,
                    count
                };
            })
            .filter((row) => row.name.trim().length > 0 && row.minutes > 0);
    }

    /**
     * Get item details by ID
     */
    async getItem(userId: string, itemId: string): Promise<EmbyItem> {
        return this.fetch<EmbyItem>(`/Users/${userId}/Items/${itemId}`);
    }

    /**
     * Get multiple items by IDs
     */
    async getItems(userId: string, itemIds: string[]): Promise<EmbyItem[]> {
        if (itemIds.length === 0) return [];

        interface ItemsResponse {
            Items: EmbyItem[];
            TotalRecordCount: number;
        }

        const response = await this.fetch<ItemsResponse>(`/Users/${userId}/Items`, {
            Ids: itemIds.join(','),
            Fields: 'Genres,Studios,People,ProductionYear,PremiereDate,CommunityRating,OfficialRating,ImageTags,BackdropImageTags,SeriesId,SeriesPrimaryImageTag'
        });

        return response.Items;
    }

    /**
     * Look items up server-wide, ignoring user permissions.
     *
     * This is *not* a substitute for `getItems()`: a user-scoped query answers
     * "may this user see it", this one answers "does it exist". That distinction
     * matters for artwork, because the image proxy fetches posters at server
     * level (`/Items/{id}/Images/Primary`), so they render no matter which
     * user is asking. Gating art on a user-scoped lookup therefore threw away
     * perfectly good posters for anything the lookup user cannot browse — a
     * hidden library, an adult folder, another user's collection — even though
     * the image itself loads fine. It is also the stricter existence check:
     * "this user can't see it" is not "it isn't there", so a made-up id is
     * still rejected here.
     */
    async lookupItems(itemIds: string[]): Promise<EmbyItem[]> {
        if (itemIds.length === 0) return [];

        interface ItemsResponse {
            Items: EmbyItem[];
            TotalRecordCount: number;
        }

        const response = await this.fetch<ItemsResponse>('/Items', {
            Ids: itemIds.join(','),
            Fields: 'Genres,Studios,People,ProductionYear,PremiereDate,CommunityRating,OfficialRating,ImageTags,BackdropImageTags,SeriesId,SeriesPrimaryImageTag'
        });

        return response.Items;
    }

    /**
     * Search multiple items by name in batches
     */
    async searchItemsByName(userId: string, names: string[], type: 'Movie' | 'Series'): Promise<EmbyItem[]> {
        if (names.length === 0) return [];

        interface ItemsResponse {
            Items: EmbyItem[];
        }

        const results: EmbyItem[] = [];
        const BATCH = 5;
        for (let i = 0; i < names.length; i += BATCH) {
            const batch = names.slice(i, i + BATCH);
            const fetched = await Promise.all(batch.map(async (name) => {
                try {
                    const response = await this.fetch<ItemsResponse>(`/Users/${userId}/Items`, {
                        searchTerm: name,
                        IncludeItemTypes: type,
                        Recursive: 'true',
                        Limit: '1',
                        Fields: 'Genres,SeriesId,Studios,People,ProductionYear,PremiereDate,CommunityRating,OfficialRating,ImageTags,BackdropImageTags,SeriesPrimaryImageTag'
                    });
                    return response.Items ?? [];
                } catch {
                    return [];
                }
            }));
            fetched.forEach(items => results.push(...items));
        }

        return results;
    }

    /**
     * Which of `names` the given user can see, matched by exact
     * (case-insensitive) title. Returns a map of lowercased title -> item.
     *
     * This is how Tracearr plays are checked against FILTER_USER_ID: their
     * item ids are usually pseudo hashes (see pseudoItemId() in tracearr.ts),
     * so the user-scoped id lookup can't vouch for them, but a user-scoped
     * title search can. Unlike searchItemsByName(), it:
     *  - looks at several results per search and keeps only an exact title
     *    match, so "Friends" can't be shadowed by a closer-ranked "Friends
     *    with Benefits";
     *  - throws if a search keeps failing, instead of returning nothing. A
     *    failed lookup must not read as "not visible" (or the play would be
     *    silently dropped), and callers cache completed months indefinitely,
     *    so it's better to fail this computation and retry later than to
     *    cache a wrong answer.
     */
    async findTitlesVisibleTo(userId: string, names: string[], type: 'Movie' | 'Series'): Promise<Map<string, EmbyItem>> {
        const visible = new Map<string, EmbyItem>();
        const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
        if (wanted.length === 0) return visible;

        interface ItemsResponse {
            Items: EmbyItem[];
        }

        const search = (name: string) =>
            this.fetch<ItemsResponse>(`/Users/${userId}/Items`, {
                searchTerm: name,
                IncludeItemTypes: type,
                Recursive: 'true',
                Limit: '10',
                Fields: 'Genres,SeriesId,Studios,People,ProductionYear,PremiereDate,CommunityRating,OfficialRating,ImageTags,BackdropImageTags,SeriesPrimaryImageTag'
            });

        const BATCH = 5;
        for (let i = 0; i < wanted.length; i += BATCH) {
            const batch = wanted.slice(i, i + BATCH);
            await Promise.all(batch.map(async (name) => {
                let response: ItemsResponse;
                try {
                    response = await search(name);
                } catch {
                    // One retry for a transient failure; a second failure
                    // propagates (see above).
                    response = await search(name);
                }
                const key = name.toLowerCase();
                const match = (response.Items ?? []).find((item) => item.Name?.trim().toLowerCase() === key);
                if (match) visible.set(key, match);
            }));
        }

        return visible;
    }

    /**
     * Browser-safe image path for an item (served by /api/proxy-image)
     */
    getImageUrl(itemId: string, imageType: 'Primary' | 'Backdrop' = 'Primary', maxWidth: number = 400): string {
        return embyImagePath(imageType === 'Backdrop' ? 'backdrop' : 'item', itemId, maxWidth);
    }

    /**
     * Browser-safe image path for an artist looked up by name
     */
    getArtistImageUrl(name: string, maxWidth: number = 400): string {
        return embyImagePath('artist', name, maxWidth);
    }

    /**
     * Browser-safe logo path for a Live TV channel using its real channel item ID
     */
    getLiveTvChannelLogoUrl(channelId: string, maxWidth: number = 400): string {
        return embyImagePath('item', channelId, maxWidth);
    }

    /**
     * Fetch all Live TV channels from Emby.
     * Returns a map of lowercase channel name → channel item ID so we can
     * resolve the correct image ID from playback-log names.
     */
    async getLiveTvChannels(userId: string): Promise<Map<string, string>> {
        interface ChannelResponse {
            Items: { Id: string; Name: string }[];
            TotalRecordCount: number;
        }
        try {
            const response = await this.fetch<ChannelResponse>('/LiveTv/Channels', {
                UserId: userId,
                Limit: '1000',
                Fields: 'PrimaryImageAspectRatio'
            });
            const map = new Map<string, string>();
            for (const ch of response.Items ?? []) {
                if (ch.Id && ch.Name) {
                    map.set(ch.Name.trim().toLowerCase().replace(/\s+/g, ' '), ch.Id);
                }
            }
            return map;
        } catch {
            return new Map();
        }
    }

    /**
     * Fetch an image from Emby. Server-side only: the key travels in a header,
     * and redirects are refused so it cannot be forwarded to another host.
     */
    fetchImage(path: string, maxWidth: number): Promise<Response> {
        return fetch(`${this.baseUrl}${path}?maxWidth=${maxWidth}`, {
            headers: { 'X-Emby-Token': this.apiKey },
            redirect: 'error',
            signal: AbortSignal.timeout(15_000)
        });
    }

    /**
     * Browser-safe user profile image path
     */
    getUserImageUrl(userId: string, maxWidth: number = 200): string {
        return embyImagePath('user', userId, maxWidth);
    }

    /**
     * Get total episode count for a series
     */
    async getSeriesEpisodeCount(userId: string, seriesId: string): Promise<number> {
        interface ItemsResponse {
            TotalRecordCount: number;
        }

        const response = await this.fetch<ItemsResponse>(`/Users/${userId}/Items`, {
            ParentId: seriesId,
            IncludeItemTypes: 'Episode',
            Recursive: 'true',
            Limit: '1'
        });

        return response.TotalRecordCount || 0;
    }
}

// Export singleton instance
export const emby = new EmbyClient();
