import { json } from '@sveltejs/kit';
import { emby } from '$lib/server/emby';
import { setAuthSession } from '$lib/server/auth';
import { reserveLoginAttempt } from '$lib/server/loginLimit';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, cookies, getClientAddress }) => {
    const body = await request.json().catch(() => null) as { username?: unknown; password?: unknown } | null;
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';

    if (!username || !password || username.length > 200) {
        return json({ valid: false, error: 'Username and password are required' }, { status: 400 });
    }

    // getClientAddress throws if ADDRESS_HEADER is set but a request lacks it
    // (e.g. someone connecting directly instead of through the proxy)
    let address = 'unknown';
    try {
        address = getClientAddress();
    } catch {
        // fall back to a shared bucket
    }

    const attempt = reserveLoginAttempt(address, username);
    if (!attempt) {
        return json({ valid: false, error: 'Too many attempts, try again later' }, { status: 429 });
    }

    try {
        const user = await emby.authenticateUser(username, password);

        if (!user) {
            return json({ valid: false, error: 'Invalid username or password' }, { status: 401 });
        }
        attempt.succeeded();

        const host = request.headers.get('host') ?? '';
        const isIpAddress = /^\d+\.\d+\.\d+\.\d+/.test(host);
        const isSecure = !isIpAddress;
        setAuthSession(cookies, { userId: user.Id, username: user.Name }, isSecure);

        return json({ valid: true, userId: user.Id, username: user.Name });
    } catch (error) {
        attempt.release();
        console.error('Error logging in user:', error);
        return json({ valid: false, error: 'Failed to connect to Emby server' }, { status: 500 });
    }
};
