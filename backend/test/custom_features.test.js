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
const telegram_bot_api = require('../telegram_bot');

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

        it('builds clean getBaseURL without duplicate ports or :17442 on HTTPS URLs', function () {
            const prevUrl = config_api.getConfigItem('ytdl_url');
            const prevPort = config_api.getConfigItem('ytdl_port');
            try {
                config_api.setConfigItem('ytdl_port', '17442');
                config_api.setConfigItem('ytdl_url', 'http://192.168.1.10:8998/');
                assert.strictEqual(utils.getBaseURL(), 'http://192.168.1.10:8998');

                config_api.setConfigItem('ytdl_url', 'https://ytdl.example.nl/');
                assert.strictEqual(utils.getBaseURL(), 'https://ytdl.example.nl');

                config_api.setConfigItem('ytdl_url', 'http://example.com');
                assert.strictEqual(utils.getBaseURL(), 'http://example.com:17442');
            } finally {
                config_api.setConfigItem('ytdl_url', prevUrl);
                config_api.setConfigItem('ytdl_port', prevPort);
            }
        });
    });

    describe('yt-dlp args & binary path resolution', function () {
        it('generates fallback format and remux args for yt-dlp video', async function () {
            const args = await downloader_api.generateArgs('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'video', {}, null, true);
            assert(args.includes('bestvideo+bestaudio/best'), `Expected fallback format in args: ${args.join(' ')}`);
            assert(args.includes('--merge-output-format'));
            assert(args.includes('--remux-video'));
            assert(args.some(a => a.includes('+faststart')), 'Expected +faststart postprocessor args for seekable MP4s');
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

        it('detects curl (35) / TLSV1_ALERT_INTERNAL_ERROR for automatic TLS fallback', function () {
            assert.strictEqual(youtubedl_api.isCurlTlsError({ stderr: 'curl: (35) TLS connect error: TLSV1_ALERT_INTERNAL_ERROR' }), true);
            assert.strictEqual(youtubedl_api.isCurlTlsError({ stderr: 'HTTP Error 404: Not Found' }), false);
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

            // hidden_only=true returns ONLY hidden category files and playlists
            const hiddenOnlyRes = await files_api.getAllFiles(null, null, null, 'both', false, null, null, null, true, true);
            assert.strictEqual(hiddenOnlyRes.file_count, 1);
            assert.strictEqual(hiddenOnlyRes.files[0].title, 'Secret Video');

            const hiddenOnlyPlaylists = await categories_api.getCategoriesAsPlaylists(true, true);
            assert.strictEqual(hiddenOnlyPlaylists.length, 1);
            assert.strictEqual(hiddenOnlyPlaylists[0].uid, 'cat-secret');
        });

        it('re-applies category rules on an existing file via recategorizeFile', async function () {
            await db_api.insertRecordIntoTable('categories', {
                uid: 'cat-private',
                name: 'Private',
                hidden: true,
                custom_output: '',
                rules: [
                    { preceding_operator: null, property: 'webpage_url', comparator: 'includes', value: 'secret-domain.example' }
                ]
            });

            const fileUid = uuid();
            await db_api.insertRecordIntoTable('files', {
                uid: fileUid,
                title: 'Misclassified Clip',
                url: 'https://secret-domain.example/watch/123',
                isAudio: false,
                duration: 30,
                registered: 500,
                category: null
            });

            const recat = await categories_api.recategorizeFile(fileUid);
            assert.strictEqual(recat.success, true);
            assert(recat.category && recat.category.uid === 'cat-private');

            const updated = await db_api.getRecord('files', { uid: fileUid });
            assert(updated && updated.category && updated.category.uid === 'cat-private');

            // Changing URL so no rule matches clears the category
            await db_api.updateRecord('files', { uid: fileUid }, { url: 'https://other.example/video' });
            const cleared = await categories_api.recategorizeFile(fileUid);
            assert.strictEqual(cleared.success, true);
            assert.strictEqual(cleared.category, null);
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

    describe('Interactive Telegram bot (format picker & chat delivery)', function () {
        afterEach(function () {
            telegram_bot_api.attachBot(null);
            telegram_bot_api.setDownloader(null);
            telegram_bot_api.setFilesApi(null);
            telegram_bot_api.setTranscoder(null);
            config_api.setConfigItem('ytdl_telegram_chat_id', '');
        });

        it('extracts deduplicated video heights and audio option with estimated sizes', function () {
            const sampleInfo = {
                title: 'Demo Video',
                formats: [
                    { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 3 * 1024 * 1024 },
                    { format_id: '137', ext: 'mp4', height: 1080, vcodec: 'avc1', acodec: 'none', filesize: 40 * 1024 * 1024 },
                    { format_id: '136', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'none', filesize: 20 * 1024 * 1024 },
                    { format_id: '247', ext: 'webm', height: 720, vcodec: 'vp9', acodec: 'none', filesize: 18 * 1024 * 1024 }
                ]
            };

            const opts = telegram_bot_api.extractFormatOptions(sampleInfo);
            assert.strictEqual(opts[0].type, 'video');
            assert.strictEqual(opts[0].maxHeight, null);
            assert.strictEqual(opts[1].type, 'audio');
            assert(opts.some(o => o.maxHeight === '1080'));
            assert(opts.some(o => o.maxHeight === '720'));
            // Deduplicated 720p
            assert.strictEqual(opts.filter(o => o.maxHeight === '720').length, 1);
        });

        it('walks through link -> format button -> send-in-chat button -> createDownload -> sendVideo', async function () {
            config_api.setConfigItem('ytdl_telegram_chat_id', '99999');

            const sentMessages = [];
            const editedMessages = [];
            const sentVideos = [];
            const createdDownloads = [];

            const mockBot = {
                removeAllListeners: () => {},
                on: () => {},
                sendMessage: async (chatId, text, opts) => {
                    const msg = { message_id: sentMessages.length + 1, chatId, text, opts };
                    sentMessages.push(msg);
                    return msg;
                },
                editMessageText: async (text, opts) => {
                    editedMessages.push({ text, opts });
                    return true;
                },
                editMessageReplyMarkup: async () => true,
                answerCallbackQuery: async () => true,
                sendChatAction: async () => true,
                sendVideo: async (chatId, stream, opts, fileOpts) => {
                    if (stream && typeof stream.destroy === 'function') stream.destroy();
                    sentVideos.push({ chatId, opts, fileOpts });
                    return true;
                },
                sendAudio: async () => true
            };

            const mockDownloader = {
                getVideoInfoByURL: async () => [{
                    title: 'Awesome Clip',
                    uploader: 'Creator',
                    duration: 125,
                    formats: [
                        { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a', filesize: 2 * 1024 * 1024 },
                        { format_id: '136', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'none', filesize: 10 * 1024 * 1024 }
                    ]
                }],
                createDownload: async (url, type, options) => {
                    createdDownloads.push({ url, type, options });
                    return { uid: 'dl-tg-1', url, type, options };
                }
            };

            telegram_bot_api.attachBot(mockBot);
            telegram_bot_api.setDownloader(mockDownloader);

            // 1. User sends a YouTube URL
            await telegram_bot_api.handleIncomingMessage(mockBot, {
                chat: { id: 99999 },
                text: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
            });

            assert.strictEqual(editedMessages.length, 1);
            const formatButtons = editedMessages[0].opts.reply_markup.inline_keyboard.flat();
            const btn720 = formatButtons.find(b => b.text.includes('720p'));
            assert(btn720, 'Expected a 720p button in inline keyboard');

            // 2. User taps 720p button -> should ask whether to send in chat
            await telegram_bot_api.handleCallbackQuery(mockBot, {
                id: 'cb-1',
                data: btn720.callback_data,
                message: { chat: { id: 99999 }, message_id: 1 }
            });

            assert.strictEqual(editedMessages.length, 2);
            const deliveryButtons = editedMessages[1].opts.reply_markup.inline_keyboard.flat();
            const sendInChatBtn = deliveryButtons.find(b => b.text.includes('sturen in chat'));
            assert(sendInChatBtn, 'Expected a send-in-chat button');

            // 3. User taps "Opslaan & sturen in chat"
            await telegram_bot_api.handleCallbackQuery(mockBot, {
                id: 'cb-2',
                data: sendInChatBtn.callback_data,
                message: { chat: { id: 99999 }, message_id: 1 }
            });

            assert.strictEqual(createdDownloads.length, 1);
            assert.strictEqual(createdDownloads[0].type, 'video');
            assert.strictEqual(createdDownloads[0].options.maxHeight, '720');
            assert.strictEqual(createdDownloads[0].options.telegramReply.sendInChat, true);

            // 4. Download finishes -> bot uploads the video directly into the chat
            const tmpFile = path.join('appdata', 'tg_test_video.mp4');
            await fs.writeFile(tmpFile, 'SMALL_VIDEO_CONTENT');
            try {
                await telegram_bot_api.onDownloadComplete(createdDownloads[0], [{
                    uid: 'file-tg-1',
                    title: 'Awesome Clip',
                    isAudio: false,
                    path: tmpFile,
                    size: 19,
                    category: { uid: 'cat-1', name: 'Clips' }
                }]);
                assert.strictEqual(sentVideos.length, 1);
                assert.strictEqual(sentVideos[0].chatId, 99999);
                assert(sentVideos[0].opts.caption.includes('Awesome Clip'));
            } finally {
                await fs.remove(tmpFile);
            }
        });

        it('builds sensible FFmpeg transcode args and transcodes oversized (>50MB) video with link to original', async function () {
            const videoArgs = telegram_bot_api.buildTelegramTranscodeArgs('/in/big.mp4', '/tmp/out.mp4', false, 600);
            assert(videoArgs.includes('libx264'));
            assert(videoArgs.includes('+faststart'));
            assert(videoArgs.includes('-fs'));

            const audioArgs = telegram_bot_api.buildTelegramTranscodeArgs('/in/big.mp3', '/tmp/out.mp3', true, 7200);
            assert(audioArgs.includes('libmp3lame'));
            assert(audioArgs.includes('-fs'));

            const sentMessages = [];
            const sentVideos = [];
            let transcoderCalled = false;

            const mockBot = {
                removeAllListeners: () => {},
                on: () => {},
                sendMessage: async (chatId, text, opts) => { sentMessages.push({ chatId, text, opts }); return { message_id: 1 }; },
                sendChatAction: async () => true,
                sendVideo: async (chatId, stream, opts, fileOpts) => {
                    if (stream && typeof stream.destroy === 'function') stream.destroy();
                    sentVideos.push({ chatId, opts, fileOpts });
                    return true;
                }
            };

            const origFile = path.join('appdata', 'tg_big_orig.mp4');
            const transcodedTemp = path.join('appdata', 'tg_big_transcoded.mp4');
            // Create a sparse 52 MB file so fs.statSync reports > 50 MB without writing 52 MB of disk data
            const fd = fs.openSync(origFile, 'w');
            fs.ftruncateSync(fd, 52 * 1024 * 1024);
            fs.closeSync(fd);

            telegram_bot_api.attachBot(mockBot);
            telegram_bot_api.setTranscoder(async (inputPath, isAudio, duration) => {
                transcoderCalled = true;
                assert.strictEqual(isAudio, false);
                assert.strictEqual(duration, 600);
                await fs.writeFile(transcodedTemp, 'COMPRESSED_VIDEO');
                return { outputPath: transcodedTemp, sizeBytes: 16 };
            });

            try {
                await telegram_bot_api.onDownloadComplete(
                    { options: { telegramReply: { chatId: 99999, sendInChat: true, formatLabel: '1080p' } } },
                    [{
                        uid: 'big-file-uid',
                        title: 'Huge 4K Video',
                        isAudio: false,
                        duration: 600,
                        path: origFile,
                        size: 52 * 1024 * 1024
                    }]
                );

                assert.strictEqual(transcoderCalled, true);
                assert.strictEqual(sentMessages.length, 1);
                assert(sentMessages[0].text.includes('FFmpeg'));
                assert.strictEqual(sentVideos.length, 1);
                assert.strictEqual(sentVideos[0].opts.parse_mode, 'HTML');
                assert(sentVideos[0].opts.caption.includes('Origineel openen'));
                assert(sentVideos[0].opts.caption.includes('/api/downloadFile/big-file-uid'));
                // Verify temporary transcoded file was cleaned up after sending
                assert.strictEqual(fs.existsSync(transcodedTemp), false);
            } finally {
                await fs.remove(origFile).catch(() => {});
                await fs.remove(transcodedTemp).catch(() => {});
            }
        });

        it('supports chat-only mode (go:...:2) and removes file and download record from server after sending', async function () {
            config_api.setConfigItem('ytdl_telegram_chat_id', '99999');

            const editedMessages = [];
            const sentVideos = [];
            const createdDownloads = [];
            const deletedUids = [];

            const mockBot = {
                removeAllListeners: () => {},
                on: () => {},
                sendMessage: async () => ({ message_id: 1 }),
                editMessageText: async (text, opts) => { editedMessages.push({ text, opts }); return true; },
                editMessageReplyMarkup: async () => true,
                answerCallbackQuery: async () => true,
                sendChatAction: async () => true,
                sendVideo: async (chatId, stream, opts, fileOpts) => {
                    if (stream && typeof stream.destroy === 'function') stream.destroy();
                    sentVideos.push({ chatId, opts, fileOpts });
                    return true;
                }
            };

            const mockDownloader = {
                getVideoInfoByURL: async () => [{
                    title: 'Ephemeral Clip',
                    duration: 45,
                    formats: [
                        { format_id: '136', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'mp4a', filesize: 5 * 1024 * 1024 }
                    ]
                }],
                createDownload: async (url, type, options) => {
                    const dl = { uid: 'dl-chat-only-1', url, type, options };
                    createdDownloads.push(dl);
                    return dl;
                }
            };

            telegram_bot_api.attachBot(mockBot);
            telegram_bot_api.setDownloader(mockDownloader);
            telegram_bot_api.setFilesApi({
                deleteFile: async (uid, blacklistMode) => {
                    deletedUids.push({ uid, blacklistMode });
                    return true;
                }
            });

            await telegram_bot_api.handleIncomingMessage(mockBot, {
                chat: { id: 99999 },
                text: 'https://www.youtube.com/watch?v=ephemeral123'
            });

            const fmtButtons = editedMessages[0].opts.reply_markup.inline_keyboard.flat();
            const bestBtn = fmtButtons[0];
            await telegram_bot_api.handleCallbackQuery(mockBot, {
                id: 'cb-fmt',
                data: bestBtn.callback_data,
                message: { chat: { id: 99999 }, message_id: 1 }
            });

            // Delivery keyboard must include 3rd button (:2) for chat-only
            const deliveryButtons = editedMessages[1].opts.reply_markup.inline_keyboard.flat();
            const chatOnlyBtn = deliveryButtons.find(b => b.callback_data.endsWith(':2'));
            assert(chatOnlyBtn, 'Expected chat-only delivery button');

            await telegram_bot_api.handleCallbackQuery(mockBot, {
                id: 'cb-go',
                data: chatOnlyBtn.callback_data,
                message: { chat: { id: 99999 }, message_id: 1 }
            });

            assert.strictEqual(createdDownloads.length, 1);
            assert.strictEqual(createdDownloads[0].options.telegramReply.sendInChat, true);
            assert.strictEqual(createdDownloads[0].options.telegramReply.deleteAfterSend, true);

            // Seed download_queue entry and temp file on disk
            await db_api.insertRecordIntoTable('download_queue', { uid: 'dl-chat-only-1', title: 'Ephemeral Clip', finished: true });
            const tmpFile = path.join('appdata', 'tg_chat_only.mp4');
            await fs.writeFile(tmpFile, 'EPHEMERAL_VIDEO');

            try {
                await telegram_bot_api.onDownloadComplete(createdDownloads[0], [{
                    uid: 'file-chat-only-1',
                    title: 'Ephemeral Clip',
                    isAudio: false,
                    path: tmpFile,
                    size: 15
                }]);

                assert.strictEqual(sentVideos.length, 1);
                assert.strictEqual(sentVideos[0].opts.has_spoiler, true);
                assert.strictEqual(deletedUids.length, 1);
                assert.strictEqual(deletedUids[0].uid, 'file-chat-only-1');
                assert.strictEqual(deletedUids[0].blacklistMode, false);
                assert.strictEqual(fs.existsSync(tmpFile), false);

                const remainingDl = await db_api.getRecord('download_queue', { uid: 'dl-chat-only-1' });
                assert.strictEqual(remainingDl, undefined);
            } finally {
                await fs.remove(tmpFile).catch(() => {});
            }
        });

        it('respects ytdl_telegram_send_as_spoiler=false by omitting has_spoiler on sendVideo', async function () {
            config_api.setConfigItem('ytdl_telegram_send_as_spoiler', false);
            const sentVideos = [];
            const mockBot = {
                removeAllListeners: () => {},
                on: () => {},
                sendMessage: async () => ({ message_id: 1 }),
                sendChatAction: async () => true,
                sendVideo: async (chatId, stream, opts) => {
                    if (stream && typeof stream.destroy === 'function') stream.destroy();
                    sentVideos.push({ chatId, opts });
                    return true;
                }
            };
            telegram_bot_api.attachBot(mockBot);

            const tmpFile = path.join('appdata', 'tg_no_spoiler.mp4');
            await fs.writeFile(tmpFile, 'VIDEO_DATA');
            try {
                await telegram_bot_api.onDownloadComplete(
                    { options: { telegramReply: { chatId: 99999, sendInChat: true, formatLabel: '720p' } } },
                    [{ uid: 'no-spoiler-1', title: 'Regular Clip', isAudio: false, path: tmpFile, size: 10 }]
                );
                assert.strictEqual(sentVideos.length, 1);
                assert.strictEqual(sentVideos[0].opts.has_spoiler, undefined);
            } finally {
                config_api.setConfigItem('ytdl_telegram_send_as_spoiler', true);
                await fs.remove(tmpFile).catch(() => {});
            }
        });
    });

    describe('Media duration extraction & repair', function () {
        it('falls back to ffprobe when info.json lacks duration and repairs existing 0:00 records', async function () {
            const origProbe = utils.probeMediaMetadata;
            utils.probeMediaMetadata = async () => ({ duration: 187.4, width: 1280, height: 720, vcodec: 'h264', acodec: 'aac' });

            const tmpVid = path.join('appdata', 'missing_dur_test.mp4');
            const tmpJson = path.join('appdata', 'missing_dur_test.info.json');
            await fs.writeFile(tmpVid, 'DUMMY_MP4');
            await fs.writeJson(tmpJson, {
                title: 'No Duration Video',
                webpage_url: 'https://example.com/v1',
                uploader: 'Tester',
                duration: null,
                _filename: tmpVid
            });

            try {
                const registered = await files_api.registerFileDB(tmpVid, 'video');
                assert(registered);
                assert.strictEqual(registered.duration, 187);
                assert.strictEqual(registered.height, 720);

                // Seed an older broken record with duration 0 and verify repairMissingDurations fixes it
                const brokenUid = uuid();
                await db_api.insertRecordIntoTable('files', {
                    uid: brokenUid,
                    title: 'Old Broken Duration',
                    isAudio: false,
                    duration: 0,
                    path: tmpVid
                });
                const repairedCount = await files_api.repairMissingDurations();
                assert.strictEqual(repairedCount, 1);
                const fixed = await db_api.getRecord('files', { uid: brokenUid });
                assert.strictEqual(fixed.duration, 187);
                assert.strictEqual(fixed.height, 720);
            } finally {
                utils.probeMediaMetadata = origProbe;
                await fs.remove(tmpVid).catch(() => {});
                await fs.remove(tmpJson).catch(() => {});
            }
        });
    });
});
