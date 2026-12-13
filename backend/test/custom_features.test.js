/* eslint-disable no-undef */
const assert = require('assert');
const path = require('path');
const fs = require('fs-extra');
const low = require('lowdb');
const FileSync = require('lowdb/adapters/FileSync');
const { v4: uuid } = require('uuid');

const config_api = require('../config');
const db_api = require('../db');
const utils = require('../utils');
const categories_api = require('../categories');
const files_api = require('../files');
const downloader_api = require('../downloader');
const youtubedl_api = require('../youtube-dl');

describe('Modernized yt-dlp, Categories & GET API support', function () {
    const test_db_file = 'local_db_custom_test.json';

    before(async function () {
        fs.ensureDirSync('./appdata');
        config_api.initialize();
        config_api.setConfigItem('ytdl_use_local_db', true);
        config_api.setConfigItem('ytdl_default_downloader', 'yt-dlp');

        const adapter = new FileSync('./appdata/db_custom_test.json');
        const db = low(adapter);
        const users_adapter = new FileSync('./appdata/users_custom_test.json');
        const users_db = low(users_adapter);

        db_api.initialize(db, users_db, test_db_file);
        db_api.setLocalDBMode(true);
    });

    after(async function () {
        await fs.remove(`./appdata/${test_db_file}`);
        await fs.remove('./appdata/db_custom_test.json');
        await fs.remove('./appdata/users_custom_test.json');
    });

    beforeEach(async function () {
        await db_api.removeAllRecords('categories');
        await db_api.removeAllRecords('files');
        await db_api.removeAllRecords('download_queue');
    });

    describe('yt-dlp JSON output parsing', function () {
        it('ignores non-JSON warning/status lines mixed with JSON output', function () {
            const lines = [
                'WARNING: [youtube] Some extractor warning',
                '[download] Destination: video.mp4',
                '{"id":"abc123","title":"Test Video","webpage_url":"https://www.youtube.com/watch?v=abc123"}'
            ];
            const parsed = utils.parseOutputJSON(lines, null);
            assert(Array.isArray(parsed));
            assert.strictEqual(parsed.length, 1);
            assert.strictEqual(parsed[0].id, 'abc123');
            assert.strictEqual(parsed[0].title, 'Test Video');
        });

        it('returns null when err is set and no JSON is parseable', function () {
            const parsed = utils.parseOutputJSON(null, { stderr: 'ERROR: Video unavailable', stdout: '' });
            assert.strictEqual(parsed, null);
        });

        it('handles missing format_id in getExpectedFileSize safely', function () {
            const size = utils.getExpectedFileSize([{ title: 'No format_id' }]);
            assert.strictEqual(size, 0);
        });
    });

    describe('yt-dlp args & binary path resolution', function () {
        it('generates fallback format and remux args for yt-dlp video', async function () {
            const args = await downloader_api.generateArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'video', {}, null, true);
            assert(args.includes('bestvideo+bestaudio/best'), `Expected fallback format in args: ${args.join(' ')}`);
            assert(args.includes('--merge-output-format'));
            assert(args.includes('--remux-video'));
        });

        it('injects modern yt-dlp value args cleanly', async function () {
            const args = await downloader_api.generateArgs(
                'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
                'video',
                { additionalArgs: '--extractor-args,,youtube:player_client=default,,--js-runtimes,,deno' },
                null,
                true
            );
            const extIdx = args.indexOf('--extractor-args');
            assert(extIdx !== -1 && args[extIdx + 1] === 'youtube:player_client=default');
            const jsIdx = args.indexOf('--js-runtimes');
            assert(jsIdx !== -1 && args[jsIdx + 1] === 'deno');
        });

        it('resolves system yt-dlp when YTDL_USE_SYSTEM_YTDLP=true', function () {
            const prev = process.env.YTDL_USE_SYSTEM_YTDLP;
            const prevPath = process.env.YTDL_SYSTEM_YTDLP_PATH;
            try {
                process.env.YTDL_USE_SYSTEM_YTDLP = 'true';
                process.env.YTDL_SYSTEM_YTDLP_PATH = '/usr/local/bin/yt-dlp';
                assert.strictEqual(youtubedl_api.useSystemYtDlp('yt-dlp'), true);
                assert.strictEqual(youtubedl_api.getYoutubeDLPath('yt-dlp'), '/usr/local/bin/yt-dlp');

                process.env.YTDL_USE_SYSTEM_YTDLP = 'false';
                assert.strictEqual(youtubedl_api.useSystemYtDlp('yt-dlp'), false);
                assert(youtubedl_api.getYoutubeDLPath('yt-dlp').includes(path.join('appdata', 'bin', 'yt-dlp')));
            } finally {
                if (prev === undefined) delete process.env.YTDL_USE_SYSTEM_YTDLP;
                else process.env.YTDL_USE_SYSTEM_YTDLP = prev;
                if (prevPath === undefined) delete process.env.YTDL_SYSTEM_YTDLP_PATH;
                else process.env.YTDL_SYSTEM_YTDLP_PATH = prevPath;
            }
        });
    });

    describe('Categories: auto rules (title/URL/regex), manual assignment & hiding', function () {
        it('matches title rule even when only title (not fulltitle) is set, without crashing on missing fields', async function () {
            await db_api.insertRecordIntoTable('categories', {
                uid: 'cat-music',
                name: 'Music',
                hidden: false,
                custom_output: '',
                rules: [
                    { preceding_operator: null, property: 'fulltitle', comparator: 'includes', value: 'official audio' }
                ]
            });

            const matched = await categories_api.categorize([{ title: 'Artist - Song (Official Audio)' }]);
            assert(matched && matched.uid === 'cat-music');

            const unmatched = await categories_api.categorize([{ uploader: 'NoTitleField' }]);
            assert.strictEqual(unmatched, null);
        });

        it('matches URL rule using source_url or webpage_url and regex comparator', async function () {
            await db_api.insertRecordIntoTable('categories', {
                uid: 'cat-shorts',
                name: 'Shorts',
                hidden: false,
                custom_output: '',
                rules: [
                    { preceding_operator: null, property: 'webpage_url', comparator: 'regex', value: 'youtube\\.com/shorts/' }
                ]
            });

            const matched = await categories_api.categorize(
                [{ title: 'Quick clip', webpage_url: 'https://www.youtube.com/watch?v=xyz' }],
                'https://www.youtube.com/shorts/xyz'
            );
            assert(matched && matched.uid === 'cat-shorts');
        });

        it('resolves manual category by UID or case-insensitive name', async function () {
            await db_api.insertRecordIntoTable('categories', {
                uid: 'cat-podcasts',
                name: 'Podcasts',
                hidden: false,
                custom_output: '',
                rules: []
            });

            const byUid = await categories_api.resolveCategory('cat-podcasts');
            assert(byUid && byUid.name === 'Podcasts');

            const byName = await categories_api.resolveCategory('podcasts');
            assert(byName && byName.uid === 'cat-podcasts');
        });

        it('hides hidden categories and their files by default, and reveals them with include_hidden=true or category_uid', async function () {
            await db_api.insertRecordIntoTable('categories', {
                uid: 'cat-public',
                name: 'Public',
                hidden: false,
                custom_output: '',
                rules: []
            });
            await db_api.insertRecordIntoTable('categories', {
                uid: 'cat-secret',
                name: 'Secret',
                hidden: true,
                custom_output: '',
                rules: []
            });

            await db_api.insertRecordIntoTable('files', {
                uid: uuid(),
                title: 'Public Video',
                isAudio: false,
                duration: 60,
                registered: 100,
                category: { uid: 'cat-public', name: 'Public' }
            });
            await db_api.insertRecordIntoTable('files', {
                uid: uuid(),
                title: 'Uncategorized Video',
                isAudio: false,
                duration: 60,
                registered: 200,
                category: null
            });
            await db_api.insertRecordIntoTable('files', {
                uid: uuid(),
                title: 'Secret Video',
                isAudio: false,
                duration: 60,
                registered: 300,
                category: { uid: 'cat-secret', name: 'Secret' }
            });

            // Default listing hides Secret Video
            const defaultRes = await files_api.getAllFiles(null, null, null, 'both', false, null, null);
            assert.strictEqual(defaultRes.file_count, 2);
            assert(!defaultRes.files.some(f => f.title === 'Secret Video'));

            // include_hidden=true reveals all 3
            const allRes = await files_api.getAllFiles(null, null, null, 'both', false, null, null, null, true);
            assert.strictEqual(allRes.file_count, 3);
            assert(allRes.files.some(f => f.title === 'Secret Video'));

            // Filtering explicitly by hidden category_uid returns its files
            const secretOnly = await files_api.getAllFiles(null, null, null, 'both', false, null, null, 'cat-secret', false);
            assert.strictEqual(secretOnly.file_count, 1);
            assert.strictEqual(secretOnly.files[0].title, 'Secret Video');

            // Auto-playlists exclude hidden categories by default
            const defaultPlaylists = await categories_api.getCategoriesAsPlaylists(false);
            assert.strictEqual(defaultPlaylists.length, 1);
            assert.strictEqual(defaultPlaylists[0].uid, 'cat-public');

            const allPlaylists = await categories_api.getCategoriesAsPlaylists(true);
            assert.strictEqual(allPlaylists.length, 2);
        });
    });

    describe('Automatic safe DB migration to Local DB', function () {
        beforeEach(async function () {
            await db_api.removeAllRecords();
            if (db_api.db) {
                db_api.db.set('mongo_to_local_migration_complete', false).write();
                db_api.db.set('new_db_system_migration_complete', false).write();
            }
            await fs.remove(path.join('appdata', 'db_backup'));
        });

        after(async function () {
            await fs.remove(path.join('appdata', 'db_backup'));
        });

        it('migrates records from MongoDB read-only, creates a safety backup, strips _id, and is idempotent', async function () {
            const fakeMongoData = {
                files: [{ _id: '507f1f77bcf86cd799439011', uid: 'f1', title: 'Old Mongo Video', isAudio: false }],
                categories: [{ _id: '507f1f77bcf86cd799439012', uid: 'c1', name: 'Old Cat', rules: [], hidden: false }],
                playlists: [],
                subscriptions: [],
                downloads: [],
                users: [],
                roles: [],
                download_queue: [],
                tasks: [],
                notifications: [],
                archives: []
            };

            const res = await db_api.autoMigrateToLocalDB({
                should_try_mongo: true,
                connection_string: 'mongodb://fake-host:27017',
                mongo_reader: async () => fakeMongoData
            });

            assert.strictEqual(res.migrated, true);
            assert.strictEqual(res.source, 'mongodb');
            assert.strictEqual(res.counts.files, 1);
            assert.strictEqual(res.counts.categories, 1);
            assert(res.backup_file && fs.existsSync(path.join('appdata', 'db_backup', res.backup_file)));

            const migratedFile = await db_api.getRecord('files', { uid: 'f1' });
            assert(migratedFile && migratedFile.title === 'Old Mongo Video');
            assert.strictEqual('_id' in migratedFile, false);
            assert.strictEqual(db_api.db.get('mongo_to_local_migration_complete').value(), true);
            assert.strictEqual(db_api.db.get('new_db_system_migration_complete').value(), true);

            // Second run must skip and never overwrite
            const secondRun = await db_api.autoMigrateToLocalDB({
                should_try_mongo: true,
                connection_string: 'mongodb://fake-host:27017',
                mongo_reader: async () => { throw new Error('Should not be called again'); }
            });
            assert.strictEqual(secondRun.migrated, false);
            assert.strictEqual(secondRun.reason, 'already_migrated');
        });

        it('falls back to latest backup in appdata/db_backup/ when MongoDB is unreachable', async function () {
            const backupDir = path.join('appdata', 'db_backup');
            await fs.ensureDir(backupDir);
            await fs.writeJson(path.join(backupDir, 'remote_db.json.1700000000.bak'), {
                files: [{ uid: 'bak-f1', title: 'Restored From Backup', isAudio: false }],
                categories: [{ uid: 'bak-c1', name: 'Backup Cat', rules: [], hidden: true }]
            });

            const res = await db_api.autoMigrateToLocalDB({
                should_try_mongo: true,
                connection_string: 'mongodb://unreachable:27017',
                mongo_reader: async () => { throw new Error('connect ECONNREFUSED'); }
            });

            assert.strictEqual(res.migrated, true);
            assert.strictEqual(res.source, 'backup');
            const restored = await db_api.getRecord('files', { uid: 'bak-f1' });
            assert(restored && restored.title === 'Restored From Backup');
        });

        it('never overwrites existing Local DB data', async function () {
            await db_api.insertRecordIntoTable('files', { uid: 'existing-1', title: 'Keep Me', isAudio: false });

            const res = await db_api.autoMigrateToLocalDB({
                should_try_mongo: true,
                connection_string: 'mongodb://fake:27017',
                mongo_reader: async () => ({ files: [{ uid: 'mongo-1', title: 'Do Not Overwrite' }] })
            });

            assert.strictEqual(res.migrated, false);
            assert.strictEqual(res.reason, 'local_db_not_empty');
            const kept = await db_api.getRecord('files', { uid: 'existing-1' });
            assert(kept && kept.title === 'Keep Me');
        });
    });
});
