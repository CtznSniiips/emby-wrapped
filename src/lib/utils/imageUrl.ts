// Image URLs that are safe to hand to the browser. Emby images are referred to
// only by what they are (item, user, artist); /api/proxy-image builds the real
// Emby request server-side, so neither the Emby address nor the API key ever
// leaves the server.

export const IMAGE_PROXY_PATH = '/api/proxy-image';

export type EmbyImageKind = 'item' | 'backdrop' | 'user' | 'artist';

export function embyImagePath(kind: EmbyImageKind, id: string, width: number): string {
    return `${IMAGE_PROXY_PATH}?${new URLSearchParams({ kind, id, w: String(width) })}`;
}

/** The <img src> for a stats image: either an Emby proxy path or a TMDB URL. */
export function imageSrc(source: string): string {
    if (source.startsWith(`${IMAGE_PROXY_PATH}?`)) return source;
    return `${IMAGE_PROXY_PATH}?url=${encodeURIComponent(source)}`;
}
