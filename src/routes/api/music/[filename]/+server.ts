import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getAuthSession } from '$lib/server/auth';
import fs from 'fs';
import path from 'path';

export const GET: RequestHandler = async ({ params, cookies }) => {
    if (!getAuthSession(cookies)) throw error(401, 'Unauthorized');

    const filename = params.filename;

    // Security: only allow alphanumeric, spaces, parentheses, dashes, and .mp3 extension
    if (!filename || !/^[\w\s().-]+\.mp3$/i.test(filename)) {
        throw error(400, 'Invalid filename');
    }

    // Look in static/music directory
    const musicDir = path.join(process.cwd(), 'static', 'music');
    const filePath = path.join(musicDir, filename);

    // Security: ensure path doesn't escape music directory
    const realPath = path.resolve(filePath);
    const realMusicDir = path.resolve(musicDir);
    if (!realPath.startsWith(realMusicDir)) {
        throw error(403, 'Forbidden');
    }

    if (!fs.existsSync(filePath)) {
        throw error(404, 'File not found');
    }

    try {
        const buffer = fs.readFileSync(filePath);

        return new Response(buffer, {
            status: 200,
            headers: {
                'Content-Type': 'audio/mpeg',
                'Content-Length': buffer.length.toString(),
                'Cache-Control': 'private, max-age=86400',
                'Accept-Ranges': 'bytes'
            }
        });
    } catch (e) {
        console.error('Error serving music file:', e);
        throw error(500, 'Failed to read file');
    }
};
