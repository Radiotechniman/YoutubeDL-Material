/* eslint-disable no-undef */
const assert = require('assert');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs-extra');
const { spawn } = require('child_process');

function httpRequest(port, method, urlPath, body = null, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const headers = Object.assign(
            {},
            payload ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            } : {},
            extraHeaders
        );
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method,
            headers
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(raw); } catch (e) {}
                resolve({ status: res.statusCode, headers: res.headers, raw, json });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function waitForServer(port, apiKey, getLogs, timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await httpRequest(port, 'GET', `/api/versionInfo?apiKey=${apiKey}`);
            if (res.status === 200) return;
        } catch (e) {}
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error(`Server did not start on port ${port} within ${timeoutMs}ms.\nLogs:\n${getLogs()}`);
}

describe('HTTP GET Download & Categories API integration', function () {
    this.timeout(20000);

    const apiKey = 'test-api-key-123';
    const port = 18442;
    let tmpDir;
    let serverProc;
    let serverLogs = '';

    before(async function () {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ytdl-material-api-test-'));
        await fs.ensureDir(path.join(tmpDir, 'appdata', 'logs'));
        await fs.ensureDir(path.join(tmpDir, 'video'));

        // Create a dummy executable yt-dlp script so startup version check succeeds offline
        const fakeYtDlp = path.join(tmpDir, 'fake-yt-dlp.sh');
        await fs.writeFile(fakeYtDlp, '#!/bin/sh\necho "2026.12.01"\n', { mode: 0o755 });

        await fs.writeJSON(path.join(tmpDir, 'appdata', 'youtube-dl.json'), {
            'yt-dlp': { version: '2026.12.01', downloader: 'yt-dlp', path: fakeYtDlp, exec: 'yt-dlp' }
        });

        // Pre-seed a finished file and finished download so we can verify GET /api/download/:uid & GET /api/downloadFile/:uid
        const samplePath = path.join(tmpDir, 'video', 'demo.mp4');
        await fs.writeFile(samplePath, 'FAKE_MP4_BYTES');

        await fs.writeJSON(path.join(tmpDir, 'appdata', 'db.json'), {
            playlists: [],
            files: [],
            configWriteFlag: false,
            downloads: {},
            subscriptions: [],
            simplified_db_migration_complete: true,
            new_db_system_migration_complete: true,
            tasks_manager_role_migration_complete: true,
            archives_migration_complete: true
        });
        await fs.writeJSON(path.join(tmpDir, 'appdata', 'local_db.json'), {
            files: [{
                uid: 'file-uid-1',
                id: 'demo',
                title: 'Demo Video',
                isAudio: false,
                size: 14,
                path: samplePath,
                category: null,
                registered: Date.now()
            }],
            playlists: [],
            categories: [],
            subscriptions: [],
            downloads: [],
            users: [],
            roles: [],
            download_queue: [{
                uid: 'dl-uid-finished',
                url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                type: 'video',
                title: 'Demo Video',
                finished: true,
                step_index: 3,
                percent_complete: 100,
                file_uids: ['file-uid-1']
            }],
            tasks: [],
            notifications: [],
            archives: [],
            test: []
        });

        const appPath = path.resolve(__dirname, '..', 'app.js');
        serverProc = spawn(process.execPath, [appPath], {
            cwd: tmpDir,
            env: {
                ...process.env,
                ytdl_port: String(port),
                ytdl_use_local_db: 'true',
                ytdl_use_api_key: 'true',
                ytdl_api_key: apiKey,
                ytdl_max_concurrent_downloads: '0',
                ytdl_allow_subscriptions: 'false',
                YTDL_USE_SYSTEM_YTDLP: 'true',
                YTDL_SYSTEM_YTDLP_PATH: fakeYtDlp
            },
            stdio: ['ignore', 'pipe', 'pipe']
        });

        serverProc.stdout.on('data', d => { serverLogs += d.toString(); });
        serverProc.stderr.on('data', d => { serverLogs += d.toString(); });

        await waitForServer(port, apiKey, () => serverLogs);
    });

    after(async function () {
        if (serverProc && !serverProc.killed) {
            serverProc.kill('SIGTERM');
            await new Promise(r => setTimeout(r, 200));
        }
        if (tmpDir) await fs.remove(tmpDir);
    });

    it('rejects requests without valid apiKey with 401 JSON', async function () {
        const res = await httpRequest(port, 'GET', '/api/download?url=https://example.com/v');
        assert.strictEqual(res.status, 401);
        assert.strictEqual(res.json.success, false);
    });

    it('validates required url and type parameters on GET /api/download', async function () {
        const missingUrl = await httpRequest(port, 'GET', `/api/download?apiKey=${apiKey}`);
        assert.strictEqual(missingUrl.status, 400);
        assert.strictEqual(missingUrl.json.success, false);

        const badType = await httpRequest(port, 'GET', `/api/download?apiKey=${apiKey}&url=https://example.com/v&type=invalid`);
        assert.strictEqual(badType.status, 400);
        assert.strictEqual(badType.json.success, false);
    });

    it('creates categories (including hidden), queues a download via GET with category, and returns JSON status/links', async function () {
        const catRes = await httpRequest(port, 'POST', `/api/createCategory?apiKey=${apiKey}`, {
            name: 'Tech',
            hidden: false
        });
        assert.strictEqual(catRes.status, 200);
        assert.strictEqual(catRes.json.success, true);

        const hiddenCatRes = await httpRequest(port, 'POST', `/api/createCategory?apiKey=${apiKey}`, {
            name: 'Private',
            hidden: true
        });
        assert.strictEqual(hiddenCatRes.status, 200);
        assert.strictEqual(hiddenCatRes.json.new_category.hidden, true);

        const listAll = await httpRequest(port, 'GET', `/api/categories?apiKey=${apiKey}`);
        assert.strictEqual(listAll.status, 200);
        assert.strictEqual(listAll.json.categories.length, 2);

        const listVisible = await httpRequest(port, 'GET', `/api/categories?apiKey=${apiKey}&include_hidden=false`);
        assert.strictEqual(listVisible.status, 200);
        assert.strictEqual(listVisible.json.categories.length, 1);
        assert.strictEqual(listVisible.json.categories[0].name, 'Tech');

        const dlRes = await httpRequest(
            port,
            'GET',
            `/api/download?apiKey=${apiKey}&url=${encodeURIComponent('https://www.youtube.com/watch?v=dQw4w9WgXcQ')}&type=video&category=Tech`
        );
        assert.strictEqual(dlRes.status, 200);
        assert.strictEqual(dlRes.json.success, true);
        assert.strictEqual(dlRes.json.status, 'queued');
        assert.strictEqual(dlRes.json.type, 'video');
        assert(dlRes.json.uid);
        assert(dlRes.json.category && dlRes.json.category.name === 'Tech');
        assert(dlRes.json.statusUrl.includes(`/api/download/${dlRes.json.uid}`));
        assert(dlRes.json.statusUrl.includes(`apiKey=${apiKey}`));

        const statusRes = await httpRequest(port, 'GET', `/api/download/${dlRes.json.uid}?apiKey=${apiKey}`);
        assert.strictEqual(statusRes.status, 200);
        assert.strictEqual(statusRes.json.uid, dlRes.json.uid);
        assert.strictEqual(statusRes.json.status, 'queued');

        const notFound = await httpRequest(port, 'GET', `/api/download/does-not-exist?apiKey=${apiKey}`);
        assert.strictEqual(notFound.status, 404);
    });

    it('returns direct file/stream/player links for finished download and serves the file via GET /api/downloadFile/:uid', async function () {
        const statusRes = await httpRequest(port, 'GET', `/api/download/dl-uid-finished?apiKey=${apiKey}`);
        assert.strictEqual(statusRes.status, 200);
        assert.strictEqual(statusRes.json.status, 'finished');
        assert(statusRes.json.fileUrl.includes('/api/downloadFile/file-uid-1'));
        assert(statusRes.json.streamUrl.includes('/api/stream?uid=file-uid-1'));
        assert(statusRes.json.playerUrl.includes('/#/player;uid=file-uid-1'));
        assert.strictEqual(statusRes.json.files.length, 1);

        const fileRes = await httpRequest(port, 'GET', `/api/downloadFile/file-uid-1?apiKey=${apiKey}`);
        assert.strictEqual(fileRes.status, 200);
        assert.strictEqual(fileRes.raw, 'FAKE_MP4_BYTES');

        const missingFile = await httpRequest(port, 'GET', `/api/downloadFile/nonexistent-uid?apiKey=${apiKey}`);
        assert.strictEqual(missingFile.status, 404);
    });

    it('streams directly via GET/HEAD/Range on /api/stream/:uid.mp4 without requiring apiKey', async function () {
        const fullRes = await httpRequest(port, 'GET', '/api/stream/file-uid-1.mp4');
        assert.strictEqual(fullRes.status, 200);
        assert.strictEqual(fullRes.headers['content-type'], 'video/mp4');
        assert.strictEqual(fullRes.headers['accept-ranges'], 'bytes');
        assert.strictEqual(fullRes.raw, 'FAKE_MP4_BYTES');

        const headRes = await httpRequest(port, 'HEAD', '/api/stream/file-uid-1.mp4');
        assert.strictEqual(headRes.status, 200);
        assert.strictEqual(headRes.headers['content-type'], 'video/mp4');
        assert.strictEqual(headRes.headers['content-length'], String('FAKE_MP4_BYTES'.length));
        assert.strictEqual(headRes.raw, '');

        const rangeRes = await httpRequest(port, 'GET', '/api/stream/file-uid-1.mp4', null, { Range: 'bytes=0-3' });
        assert.strictEqual(rangeRes.status, 206);
        assert.strictEqual(rangeRes.headers['content-range'], 'bytes 0-3/14');
        assert.strictEqual(rangeRes.raw, 'FAKE');

        const missingStream = await httpRequest(port, 'GET', '/api/stream/nonexistent-uid.mp4');
        assert.strictEqual(missingStream.status, 404);
    });
});
