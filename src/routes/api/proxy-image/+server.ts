import type { RequestHandler } from './$types';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getAuthSession } from '$lib/server/auth';
import { emby, isEmbyItemId } from '$lib/server/emby';

// Use /tmp for cache to work with read-only filesystem in Docker
const CACHE_DIR = process.env.NODE_ENV === 'production' ? '/tmp/image-cache' : '.cache/images';

// Raster formats only: SVG or HTML served from this origin could run script.
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
// Once the disk cache reaches this, new images are served but not stored
// (in Docker it lives on a tmpfs, so it counts against memory)
const MAX_CACHE_BYTES = 256 * 1024 * 1024;
// The only sizes the app asks for; anything else would just multiply cache entries.
const WIDTHS = new Set([200, 400]);

interface ImageRequest {
    key: string;
    load: () => Promise<Response>;
}

/**
 * Turn the query into one of the few requests this proxy is willing to make.
 * The caller never chooses an Emby host, port or path.
 */
function parseImageRequest(params: URLSearchParams): ImageRequest | null {
    const external = params.get('url');
    if (external !== null) return parseTmdbRequest(external);

    const kind = params.get('kind');
    const id = params.get('id') ?? '';
    const width = Number(params.get('w'));
    if (!WIDTHS.has(width)) return null;

    let path: string;
    if ((kind === 'item' || kind === 'backdrop') && isEmbyItemId(id)) {
        path = `/Items/${id}/Images/${kind === 'item' ? 'Primary' : 'Backdrop'}`;
    } else if (kind === 'user' && isEmbyItemId(id)) {
        path = `/Users/${id}/Images/Primary`;
    } else if (kind === 'artist' && id.length > 0 && id.length <= 200 && id !== '.' && id !== '..') {
        // encodeURIComponent keeps the name inside a single path segment
        path = `/Artists/${encodeURIComponent(id)}/Images/Primary`;
    } else {
        return null;
    }

    return { key: `emby:${path}:${width}`, load: () => emby.fetchImage(path, width) };
}

function parseTmdbRequest(value: string): ImageRequest | null {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }
    // origin covers scheme, host and port
    if (url.origin !== 'https://image.tmdb.org' || !url.pathname.startsWith('/t/p/')) return null;

    const target = `${url.origin}${url.pathname}`;
    return {
        key: target,
        load: () => fetch(target, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
    };
}

// Ensure cache directory exists
try {
    if (!existsSync(CACHE_DIR)) {
        mkdirSync(CACHE_DIR, { recursive: true });
    }
} catch (e) {
    console.warn('Could not create image cache directory:', e);
}

let cacheBytes = 0;
try {
    for (const file of readdirSync(CACHE_DIR)) cacheBytes += statSync(join(CACHE_DIR, file)).size;
} catch {
    // No cache directory: nothing to count
}

function imageResponse(body: Buffer, contentType: string, cache: 'HIT' | 'MISS'): Response {
    return new Response(new Uint8Array(body), {
        status: 200,
        headers: {
            'Content-Type': contentType,
            // private: these require a login, so shared caches must not keep them
            'Cache-Control': 'private, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
            'X-Cache': cache
        }
    });
}

export const GET: RequestHandler = async ({ url, cookies }) => {
    if (!getAuthSession(cookies)) return new Response('Unauthorized', { status: 401 });

    const image = parseImageRequest(url.searchParams);
    if (!image) return new Response('Invalid image request', { status: 400 });

    const cachePath = join(CACHE_DIR, createHash('sha256').update(image.key).digest('hex'));
    const metaPath = cachePath + '.meta';

    // Check disk cache first
    if (existsSync(cachePath) && existsSync(metaPath)) {
        try {
            const { contentType } = JSON.parse(readFileSync(metaPath, 'utf-8'));
            if (IMAGE_TYPES.has(contentType)) {
                return imageResponse(readFileSync(cachePath), contentType, 'HIT');
            }
        } catch {
            // Cache read failed, fall through to fetch
        }
    }

    try {
        const response = await image.load();
        if (!response.ok) return new Response('Failed to fetch image', { status: 404 });

        const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!IMAGE_TYPES.has(contentType)) {
            return new Response('Not an image', { status: 415 });
        }

        if (Number(response.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) {
            return new Response('Image too large', { status: 413 });
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > MAX_IMAGE_BYTES) return new Response('Image too large', { status: 413 });

        // Write to disk cache
        try {
            if (cacheBytes + buffer.length <= MAX_CACHE_BYTES) {
                writeFileSync(cachePath, buffer);
                writeFileSync(metaPath, JSON.stringify({ contentType }));
                cacheBytes += buffer.length;
            }
        } catch (e) {
            console.error('Failed to write to cache:', e);
        }

        return imageResponse(buffer, contentType, 'MISS');
    } catch (e) {
        console.warn(`Image fetch failed for ${image.key}:`, e);
        return new Response('Failed to fetch image', { status: 502 });
    }
};
