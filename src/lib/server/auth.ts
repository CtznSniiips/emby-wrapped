import type { Cookies } from '@sveltejs/kit';
import { randomBytes } from 'crypto';
import { emby } from './emby';

export const AUTH_COOKIE_NAME = 'wrapped_auth';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// How long a session is trusted before the account is checked against Emby again
const RECHECK_MS = 5 * 60 * 1000;
const RECHECK_TIMEOUT_MS = 5000;

export interface AuthSession {
    userId: string;
    username: string;
}

interface StoredSession extends AuthSession {
    expiresAt: number;
    checkedAt: number;
}

// In-memory session store: token → session data
// Sessions survive until expiry, explicit logout or server restart.
// For persistence across restarts, swap this Map for a file or SQLite store.
const sessionStore = new Map<string, StoredSession>();

export function setAuthSession(cookies: Cookies, session: AuthSession, secure: boolean): void {
    const now = Date.now();
    for (const [token, stored] of sessionStore) {
        if (stored.expiresAt <= now) sessionStore.delete(token);
    }

    // Generate a cryptographically random token - this is all the cookie holds
    const token = randomBytes(32).toString('hex');
    sessionStore.set(token, { ...session, expiresAt: now + SESSION_TTL_MS, checkedAt: now });

    cookies.set(AUTH_COOKIE_NAME, token, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure,
        maxAge: SESSION_TTL_MS / 1000
    });
}

export function getAuthSession(cookies: Cookies): AuthSession | null {
    const token = cookies.get(AUTH_COOKIE_NAME);
    if (!token) return null;
    const session = sessionStore.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
        sessionStore.delete(token);
        return null;
    }
    return { userId: session.userId, username: session.username };
}

/**
 * End the session if its Emby account has since been deleted or disabled.
 * If Emby cannot be reached the session is kept (it still expires on schedule)
 * and the check is retried after the next interval.
 */
export async function revalidateAuthSession(cookies: Cookies): Promise<void> {
    const token = cookies.get(AUTH_COOKIE_NAME);
    const session = token ? sessionStore.get(token) : undefined;
    if (!token || !session || Date.now() - session.checkedAt < RECHECK_MS) return;

    // Claim this check before awaiting so parallel requests don't repeat it
    const previousCheck = session.checkedAt;
    session.checkedAt = Date.now();

    let timer: NodeJS.Timeout | undefined;
    try {
        const users = await Promise.race([
            emby.getUsers(),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('timed out')), RECHECK_TIMEOUT_MS);
            })
        ]);
        const user = users.find((u) => u.Id === session.userId);
        if (!user || user.Policy?.IsDisabled) {
            sessionStore.delete(token);
        }
    } catch (e) {
        console.warn(`Could not re-check session (last checked ${new Date(previousCheck).toISOString()}):`, e);
    } finally {
        clearTimeout(timer);
    }
}

export function clearAuthSession(cookies: Cookies): void {
    const token = cookies.get(AUTH_COOKIE_NAME);
    if (token) {
        sessionStore.delete(token); // Remove from server-side store too
    }
    cookies.delete(AUTH_COOKIE_NAME, { path: '/' });
}
