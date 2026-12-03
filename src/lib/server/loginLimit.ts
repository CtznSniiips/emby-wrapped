// Failed-login throttling. Failures are counted per address + username, with a
// higher ceiling per address to slow down guessing across many usernames.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_PER_USER = 10;
const MAX_PER_ADDRESS = 50;

const attempts = new Map<string, { count: number; resetAt: number }>();

function current(key: string, now: number) {
    let entry = attempts.get(key);
    if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + WINDOW_MS };
        attempts.set(key, entry);
    }
    return entry;
}

/**
 * Reserve an attempt before the password is checked, so parallel requests can't
 * slip past the limit. Returns null if blocked; otherwise a handle to call
 * when the attempt turns out not to be a failed password.
 */
export function reserveLoginAttempt(address: string, username: string) {
    const now = Date.now();
    for (const [key, entry] of attempts) {
        if (now >= entry.resetAt) attempts.delete(key);
    }

    const userKey = JSON.stringify([address, username.toLowerCase()]);
    const byUser = current(userKey, now);
    const byAddress = current(JSON.stringify([address]), now);
    if (byUser.count >= MAX_PER_USER || byAddress.count >= MAX_PER_ADDRESS) return null;

    byUser.count++;
    byAddress.count++;

    return {
        succeeded() {
            attempts.delete(userKey);
            byAddress.count--;
        },
        // Emby was unreachable: this says nothing about the password
        release() {
            byUser.count--;
            byAddress.count--;
        }
    };
}
