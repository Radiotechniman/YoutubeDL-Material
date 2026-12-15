const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const execa = require('execa');

const config_api = require('./config');
const db_api = require('./db');
const logger = require('./logger');
const utils = require('./utils');

const TELEGRAM_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB Bot API upload limit
const TELEGRAM_TARGET_TRANSCODE_BYTES = 45 * 1024 * 1024; // 45 MB target for safe margin
const TELEGRAM_HARD_CAP_BYTES = 49000000; // ~46.7 MiB hard FFmpeg -fs limit
const MAX_TRANSCODE_DURATION_SEC = 6 * 3600; // 6 hours
const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const URL_REGEX = /https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)/i;

const sessions = new Map();
let active_bot = null;
let downloader_ref = null;
let files_ref = null;
let custom_transcoder = null;

function getDownloader() {
    if (!downloader_ref) {
        downloader_ref = require('./downloader');
    }
    return downloader_ref;
}

function getFilesApi() {
    if (!files_ref) {
        files_ref = require('./files');
    }
    return files_ref;
}

// Allow injecting downloader / files / transcoder in tests
exports.setDownloader = (customDownloader) => {
    downloader_ref = customDownloader;
};

exports.setFilesApi = (customFiles) => {
    files_ref = customFiles;
};

exports.setTranscoder = (fn) => {
    custom_transcoder = fn;
};

async function probeMediaInfo(filePath) {
    try {
        const { stdout } = await execa('ffprobe', [
            '-v', 'error',
            '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height',
            '-of', 'json',
            filePath
        ]);
        const parsed = JSON.parse(stdout || '{}');
        const duration = parsed.format && parsed.format.duration ? parseFloat(parsed.format.duration) : null;
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const videoStream = streams.find(s => s.codec_type === 'video');
        const audioStream = streams.find(s => s.codec_type === 'audio');
        return {
            duration: duration && !isNaN(duration) && duration > 0 ? duration : null,
            width: videoStream && videoStream.width ? Number(videoStream.width) : null,
            height: videoStream && videoStream.height ? Number(videoStream.height) : null,
            vcodec: videoStream ? videoStream.codec_name : null,
            acodec: audioStream ? audioStream.codec_name : null
        };
    } catch (err) {
        logger.warn(`ffprobe metadata lookup failed for ${filePath}: ${err.message}`);
        return { duration: null, width: null, height: null, vcodec: null, acodec: null };
    }
}

async function prepareVideoFaststartForTelegram(filePath, durationHintSec = null) {
    const info = await probeMediaInfo(filePath);
    const effectiveDuration = info.duration || (durationHintSec ? utils.durationStringToNumber(durationHintSec) : null);
    info.duration = effectiveDuration;

    // If codec is already H.264 + AAC/MP3, do a fast (<1s) lossless remux with +faststart so Telegram can seek immediately
    const isTelegramNativeVideo = info.vcodec === 'h264' && (!info.acodec || info.acodec === 'aac' || info.acodec === 'mp3');
    if (isTelegramNativeVideo) {
        const tempPath = path.join(os.tmpdir(), `ytdl-tg-faststart-${crypto.randomBytes(6).toString('hex')}.mp4`);
        try {
            await execa('ffmpeg', ['-y', '-i', filePath, '-c', 'copy', '-movflags', '+faststart', tempPath], { maxBuffer: Infinity });
            if (fs.existsSync(tempPath) && fs.statSync(tempPath).size > 0 && fs.statSync(tempPath).size <= TELEGRAM_MAX_FILE_BYTES) {
                return { uploadPath: tempPath, cleanupPath: tempPath, mediaInfo: info };
            }
            await fs.remove(tempPath).catch(() => {});
        } catch (err) {
            logger.warn(`Faststart remux failed (${err.message}); using original file.`);
            await fs.remove(tempPath).catch(() => {});
        }
        return { uploadPath: filePath, cleanupPath: null, mediaInfo: info };
    }

    // If video uses VP9/AV1/HEVC/etc., re-encode to H.264/AAC + faststart so seeking works on all Telegram clients
    if (info.vcodec && info.vcodec !== 'h264' && effectiveDuration && effectiveDuration <= MAX_TRANSCODE_DURATION_SEC) {
        try {
            const transcoded = await exports.transcodeForTelegram(filePath, false, effectiveDuration);
            const transcodedInfo = await probeMediaInfo(transcoded.outputPath);
            if (!transcodedInfo.duration) transcodedInfo.duration = effectiveDuration;
            return { uploadPath: transcoded.outputPath, cleanupPath: transcoded.outputPath, mediaInfo: transcodedInfo };
        } catch (err) {
            logger.warn(`Non-H.264 Telegram transcode failed (${err.message}); falling back to original file.`);
        }
    }

    return { uploadPath: filePath, cleanupPath: null, mediaInfo: info };
}

exports.buildTelegramTranscodeArgs = (inputPath, outputPath, isAudio, durationSec) => {
    const safeDuration = Math.max(1, Number(durationSec) || 60);
    const targetTotalKbps = Math.floor((TELEGRAM_TARGET_TRANSCODE_BYTES * 8) / (safeDuration * 1000));

    if (isAudio) {
        const audioKbps = Math.max(32, Math.min(128, targetTotalKbps));
        return [
            '-y',
            '-i', inputPath,
            '-vn',
            '-c:a', 'libmp3lame',
            '-b:a', `${audioKbps}k`,
            '-fs', String(TELEGRAM_HARD_CAP_BYTES),
            outputPath
        ];
    }

    const audioKbps = targetTotalKbps < 250 ? 64 : 96;
    const videoKbps = Math.max(120, targetTotalKbps - audioKbps);
    const maxrateKbps = Math.round(videoKbps * 1.2);
    const bufsizeKbps = videoKbps * 2;
    const maxHeight = videoKbps < 400 ? 360 : (videoKbps < 900 ? 480 : 720);

    return [
        '-y',
        '-i', inputPath,
        '-vf', `scale=-2:'min(${maxHeight},ih)'`,
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-g', '60',
        '-keyint_min', '30',
        '-sc_threshold', '0',
        '-b:v', `${videoKbps}k`,
        '-maxrate', `${maxrateKbps}k`,
        '-bufsize', `${bufsizeKbps}k`,
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        '-c:a', 'aac',
        '-b:a', `${audioKbps}k`,
        '-fs', String(TELEGRAM_HARD_CAP_BYTES),
        outputPath
    ];
};

exports.transcodeForTelegram = async (inputPath, isAudio, durationHintSec = null) => {
    if (custom_transcoder) {
        return await custom_transcoder(inputPath, isAudio, durationHintSec);
    }

    let durationSec = durationHintSec ? utils.durationStringToNumber(durationHintSec) : null;
    if (!durationSec || isNaN(durationSec) || durationSec <= 0) {
        const probed = await probeMediaInfo(inputPath);
        durationSec = probed.duration;
    }
    if (!durationSec || durationSec > MAX_TRANSCODE_DURATION_SEC) {
        throw new Error(durationSec ? `Video duration (${Math.round(durationSec / 60)} min) exceeds transcode limit` : 'Could not determine media duration');
    }

    const ext = isAudio ? 'mp3' : 'mp4';
    const outputPath = path.join(os.tmpdir(), `ytdl-tg-${crypto.randomBytes(6).toString('hex')}.${ext}`);
    const args = exports.buildTelegramTranscodeArgs(inputPath, outputPath, isAudio, durationSec);

    logger.info(`Transcoding oversized file for Telegram (${Math.round(durationSec)}s): ffmpeg ${args.join(' ')}`);
    try {
        await execa('ffmpeg', args, { maxBuffer: Infinity });
        if (!fs.existsSync(outputPath)) {
            throw new Error('FFmpeg did not produce an output file');
        }
        const sizeBytes = fs.statSync(outputPath).size;
        if (sizeBytes === 0 || sizeBytes > TELEGRAM_MAX_FILE_BYTES) {
            await fs.remove(outputPath).catch(() => {});
            throw new Error(`Transcoded file size (${formatBytes(sizeBytes) || sizeBytes}) is invalid for Telegram`);
        }
        return { outputPath, sizeBytes };
    } catch (err) {
        await fs.remove(outputPath).catch(() => {});
        throw err;
    }
};

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function sanitizeUploadFilename(filePath, isAudio) {
    const ext = isAudio ? '.mp3' : '.mp4';
    const base = path.basename(filePath, path.extname(filePath));
    const clean = base.replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/\s+/g, ' ').trim().substring(0, 80);
    return `${clean || (isAudio ? 'audio' : 'video')}${ext}`;
}

function isValidHttpUrl(urlStr) {
    try {
        const parsed = new URL(urlStr);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (e) {
        return false;
    }
}

async function sendMediaWithFallback(bot, chatId, mediaPath, isAudio, fileMeta, htmlCaption, plainCaption, mediaInfo = null) {
    const fileOptions = {
        filename: sanitizeUploadFilename(mediaPath, isAudio),
        contentType: isAudio ? 'audio/mpeg' : 'video/mp4'
    };

    const sendOnce = async (useHtml) => {
        const stream = fs.createReadStream(mediaPath);
        stream.on('error', (err) => logger.error(`Telegram upload read stream error: ${err.message}`));
        const opts = useHtml
            ? { caption: htmlCaption, parse_mode: 'HTML' }
            : { caption: plainCaption };
        if (isAudio) {
            opts.title = (fileMeta.title || 'Audio').substring(0, 128);
            if (fileMeta.uploader) opts.performer = String(fileMeta.uploader).substring(0, 128);
            if (mediaInfo && mediaInfo.duration) opts.duration = Math.round(mediaInfo.duration);
            return await bot.sendAudio(chatId, stream, opts, fileOptions);
        } else {
            opts.supports_streaming = true;
            if (config_api.getConfigItem('ytdl_telegram_send_as_spoiler') !== false) {
                opts.has_spoiler = true;
            }
            if (mediaInfo && mediaInfo.duration) opts.duration = Math.round(mediaInfo.duration);
            if (mediaInfo && mediaInfo.width) opts.width = Math.round(mediaInfo.width);
            if (mediaInfo && mediaInfo.height) opts.height = Math.round(mediaInfo.height);
            return await bot.sendVideo(chatId, stream, opts, fileOptions);
        }
    };

    try {
        return await sendOnce(true);
    } catch (htmlErr) {
        const msg = String(htmlErr && htmlErr.message || '');
        if (msg.includes('parse entities') || msg.includes('Bad Request') || msg.includes('URL')) {
            logger.warn(`Telegram media upload failed with HTML caption (${msg}); retrying with plain text caption...`);
            return await sendOnce(false);
        }
        throw htmlErr;
    }
}

function formatBytes(bytes) {
    if (!bytes || isNaN(bytes) || bytes <= 0) return null;
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDuration(seconds) {
    if (!seconds || isNaN(seconds)) return null;
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

function isAuthorizedChat(chatId) {
    const configured = config_api.getConfigItem('ytdl_telegram_chat_id');
    if (!configured || String(configured).trim() === '') {
        return true;
    }
    const allowed = String(configured)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    return allowed.includes(String(chatId));
}

function cleanupExpiredSessions() {
    const now = Date.now();
    for (const [id, session] of sessions.entries()) {
        if (now - session.createdAt > SESSION_TTL_MS) {
            sessions.delete(id);
        }
    }
}

/**
 * Extract clean selectable format options from yt-dlp info JSON.
 */
exports.extractFormatOptions = (infoObj) => {
    const formats = (infoObj && Array.isArray(infoObj.formats)) ? infoObj.formats : [];

    // Estimate best audio size for combined video+audio calculations
    let bestAudioSize = 0;
    for (const f of formats) {
        if (f && f.vcodec === 'none' && f.acodec && f.acodec !== 'none') {
            const sz = f.filesize || f.filesize_approx || 0;
            if (sz > bestAudioSize) bestAudioSize = sz;
        }
    }

    // Group video streams by height
    const heightMap = new Map();
    for (const f of formats) {
        if (!f || !f.height || f.vcodec === 'none') continue;
        const h = Number(f.height);
        if (h < 144) continue;
        const vSize = f.filesize || f.filesize_approx || 0;
        const hasAudio = f.acodec && f.acodec !== 'none';
        const estimatedTotal = vSize > 0 ? (hasAudio ? vSize : vSize + bestAudioSize) : 0;

        const existing = heightMap.get(h);
        const preferNew = !existing ||
            (f.ext === 'mp4' && existing.ext !== 'mp4') ||
            (estimatedTotal > 0 && existing.estimatedBytes === 0) ||
            ((f.tbr || 0) > (existing.tbr || 0) && existing.ext === f.ext);

        if (preferNew) {
            heightMap.set(h, {
                height: h,
                ext: f.ext || 'mp4',
                tbr: f.tbr || 0,
                estimatedBytes: estimatedTotal
            });
        }
    }

    const sortedHeights = Array.from(heightMap.values())
        .sort((a, b) => b.height - a.height)
        .slice(0, 6);

    const bestEst = sortedHeights.length > 0 ? sortedHeights[0].estimatedBytes : 0;
    const options = [
        {
            type: 'video',
            maxHeight: null,
            label: bestEst ? `🎬 Best (~${formatBytes(bestEst)})` : '🎬 Best (video)',
            shortLabel: 'Best (video)',
            estimatedBytes: bestEst
        },
        {
            type: 'audio',
            maxHeight: null,
            label: bestAudioSize ? `🎵 Audio MP3 (~${formatBytes(bestAudioSize)})` : '🎵 Audio (MP3)',
            shortLabel: 'Audio (MP3)',
            estimatedBytes: bestAudioSize
        }
    ];

    for (const entry of sortedHeights) {
        const sizeStr = entry.estimatedBytes ? ` (~${formatBytes(entry.estimatedBytes)})` : '';
        options.push({
            type: 'video',
            maxHeight: String(entry.height),
            label: `🎬 ${entry.height}p${sizeStr}`,
            shortLabel: `${entry.height}p${sizeStr}`,
            estimatedBytes: entry.estimatedBytes
        });
    }

    return options;
};

function buildFormatSelectionKeyboard(sessionId, formatOptions) {
    const rows = [];
    for (let i = 0; i < formatOptions.length; i += 2) {
        const row = [
            { text: formatOptions[i].label, callback_data: `fmt:${sessionId}:${i}` }
        ];
        if (formatOptions[i + 1]) {
            row.push({ text: formatOptions[i + 1].label, callback_data: `fmt:${sessionId}:${i + 1}` });
        }
        rows.push(row);
    }
    rows.push([{ text: '❌ Annuleren', callback_data: `cancel:${sessionId}` }]);
    return { inline_keyboard: rows };
}

function buildDeliverySelectionKeyboard(sessionId, formatIndex) {
    return {
        inline_keyboard: [
            [{ text: '💾 Alleen opslaan op server', callback_data: `go:${sessionId}:${formatIndex}:0` }],
            [{ text: '📤 Opslaan & sturen in chat', callback_data: `go:${sessionId}:${formatIndex}:1` }],
            [{ text: '💬 Alleen in chat (niet opslaan)', callback_data: `go:${sessionId}:${formatIndex}:2` }],
            [
                { text: '⬅️ Terug', callback_data: `back:${sessionId}` },
                { text: '❌ Annuleren', callback_data: `cancel:${sessionId}` }
            ]
        ]
    };
}

function buildFormatPromptText(session) {
    const metaParts = [];
    if (session.uploader) metaParts.push(`👤 ${escapeHtml(session.uploader)}`);
    if (session.duration) metaParts.push(`⏱ ${session.duration}`);
    const metaLine = metaParts.length > 0 ? `\n${metaParts.join(' • ')}` : '';
    return `🎬 <b>${escapeHtml(session.title)}</b>${metaLine}\n\nKies het gewenste formaat:`;
}

exports.attachBot = (bot) => {
    active_bot = bot;
    if (!bot) return;

    bot.removeAllListeners('message');
    bot.removeAllListeners('callback_query');
    bot.removeAllListeners('polling_error');

    bot.on('polling_error', (err) => {
        logger.warn(`Telegram polling error: ${err && err.message ? err.message : err}`);
    });

    bot.on('message', (msg) => {
        exports.handleIncomingMessage(bot, msg).catch(err => {
            logger.error(`Error handling Telegram message: ${err && err.message ? err.message : err}`);
        });
    });

    bot.on('callback_query', (query) => {
        exports.handleCallbackQuery(bot, query).catch(err => {
            logger.error(`Error handling Telegram callback_query: ${err && err.message ? err.message : err}`);
        });
    });

    logger.info('Interactive Telegram bot handlers attached.');
};

exports.handleIncomingMessage = async (bot, msg) => {
    if (!msg || !msg.chat || !msg.text) return;

    const chatId = msg.chat.id;
    const text = msg.text.trim();

    if (!isAuthorizedChat(chatId)) {
        logger.warn(`Ignoring Telegram message from unauthorized chat ID: ${chatId}`);
        return;
    }

    if (text === '/start' || text === '/help') {
        await bot.sendMessage(
            chatId,
            `👋 <b>YoutubeDL-Material Bot</b>\n\nStuur mij een video-URL (bijv. YouTube). Ik bekijk dan de beschikbare formaten, laat je kiezen welk formaat je wilt en of je het bestand ook direct in deze chat wilt ontvangen.\n\n<i>Jouw Chat ID:</i> <code>${chatId}</code>`,
            { parse_mode: 'HTML' }
        );
        return;
    }

    const match = text.match(URL_REGEX);
    if (!match) {
        await bot.sendMessage(chatId, 'Stuur een geldige video-URL om de beschikbare formaten te bekijken.');
        return;
    }

    const url = match[0];
    const statusMsg = await bot.sendMessage(
        chatId,
        '🔍 Formaten ophalen...',
        { parse_mode: 'HTML', disable_web_page_preview: true }
    );

    const downloader_api = getDownloader();
    const isExplicitPlaylist = url.includes('/playlist?') || url.includes('/playlist/');
    const infoArgs = isExplicitPlaylist ? [] : ['--no-playlist'];
    const infoList = await downloader_api.getVideoInfoByURL(url, infoArgs);

    if (!infoList || infoList.length === 0) {
        await bot.editMessageText(
            '❌ Kon geen video-informatie ophalen voor deze link.',
            { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'HTML', disable_web_page_preview: true }
        );
        return;
    }

    cleanupExpiredSessions();

    const firstInfo = infoList[0];
    const formatOptions = exports.extractFormatOptions(firstInfo);
    const sessionId = crypto.randomBytes(4).toString('hex');
    const session = {
        id: sessionId,
        chatId: chatId,
        messageId: statusMsg.message_id,
        url: url,
        title: firstInfo.title || firstInfo.fulltitle || url,
        uploader: firstInfo.uploader || firstInfo.channel || null,
        duration: formatDuration(firstInfo.duration),
        formatOptions: formatOptions,
        createdAt: Date.now()
    };
    sessions.set(sessionId, session);

    await bot.editMessageText(
        buildFormatPromptText(session),
        {
            chat_id: chatId,
            message_id: statusMsg.message_id,
            parse_mode: 'HTML',
            reply_markup: buildFormatSelectionKeyboard(sessionId, formatOptions)
        }
    );
};

exports.handleCallbackQuery = async (bot, query) => {
    if (!query || !query.data || !query.message) return;

    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;

    if (!isAuthorizedChat(chatId)) {
        await bot.answerCallbackQuery(query.id, { text: 'Niet geautoriseerd.' }).catch(() => {});
        return;
    }

    const parts = query.data.split(':');
    const action = parts[0];
    const sessionId = parts[1];
    const session = sessions.get(sessionId);

    if (!session) {
        await bot.answerCallbackQuery(query.id, { text: 'Deze selectie is verlopen. Stuur de link opnieuw.' }).catch(() => {});
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
        return;
    }

    if (action === 'cancel') {
        sessions.delete(sessionId);
        await bot.answerCallbackQuery(query.id, { text: 'Geannuleerd.' }).catch(() => {});
        await bot.editMessageText(
            `❌ Download geannuleerd voor <b>${escapeHtml(session.title)}</b>.`,
            { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' }
        );
        return;
    }

    if (action === 'back') {
        await bot.answerCallbackQuery(query.id).catch(() => {});
        await bot.editMessageText(
            buildFormatPromptText(session),
            {
                chat_id: chatId,
                message_id: messageId,
                parse_mode: 'HTML',
                reply_markup: buildFormatSelectionKeyboard(sessionId, session.formatOptions)
            }
        );
        return;
    }

    if (action === 'fmt') {
        const formatIdx = parseInt(parts[2], 10);
        const chosen = session.formatOptions[formatIdx];
        if (!chosen) {
            await bot.answerCallbackQuery(query.id, { text: 'Ongeldig formaat.' }).catch(() => {});
            return;
        }
        await bot.answerCallbackQuery(query.id).catch(() => {});

        const sizeWarning = chosen.estimatedBytes && chosen.estimatedBytes > TELEGRAM_MAX_FILE_BYTES
            ? `\n\nℹ️ <i>Geschatte grootte (${formatBytes(chosen.estimatedBytes)}) is boven de 50 MB Telegram-limiet. Als je kiest voor sturen in chat, comprimeer ik automatisch een Telegram-versie via FFmpeg.</i>`
            : '';

        await bot.editMessageText(
            `🎬 <b>${escapeHtml(session.title)}</b>\n📦 Formaat: <b>${escapeHtml(chosen.shortLabel)}</b>\n\nHoe wil je het bestand ontvangen?${sizeWarning}`,
            {
                chat_id: chatId,
                message_id: messageId,
                parse_mode: 'HTML',
                reply_markup: buildDeliverySelectionKeyboard(sessionId, formatIdx)
            }
        );
        return;
    }

    if (action === 'go') {
        const formatIdx = parseInt(parts[2], 10);
        const deliveryMode = parts[3];
        const sendInChat = deliveryMode === '1' || deliveryMode === '2';
        const deleteAfterSend = deliveryMode === '2';
        const chosen = session.formatOptions[formatIdx];
        if (!chosen) {
            await bot.answerCallbackQuery(query.id, { text: 'Ongeldig formaat.' }).catch(() => {});
            return;
        }

        sessions.delete(sessionId);
        await bot.answerCallbackQuery(query.id, { text: 'Download gestart!' }).catch(() => {});

        const deliveryLabel = deleteAfterSend
            ? 'Alleen in chat (niet opslaan op server)'
            : (sendInChat ? 'Opslaan &amp; sturen in chat' : 'Alleen opslaan op server');

        await bot.editMessageText(
            `⏳ <b>Download gestart...</b>\n🎬 ${escapeHtml(session.title)}\n📦 Formaat: <b>${escapeHtml(chosen.shortLabel)}</b>\n📤 Levering: <b>${deliveryLabel}</b>`,
            { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' }
        );

        const downloader_api = getDownloader();
        const options = {
            maxHeight: chosen.maxHeight || undefined,
            telegramReply: {
                chatId: chatId,
                messageId: messageId,
                sendInChat: sendInChat,
                deleteAfterSend: deleteAfterSend,
                formatLabel: chosen.shortLabel
            }
        };

        await downloader_api.createDownload(session.url, chosen.type, options);
    }
};

exports.onDownloadComplete = async (download, file_objs) => {
    const replyInfo = download && download.options && download.options.telegramReply;
    if (!replyInfo) return;
    if (!active_bot) {
        logger.warn('Telegram onDownloadComplete skipped: active_bot is not attached.');
        return;
    }

    const { chatId, sendInChat, deleteAfterSend, formatLabel } = replyInfo;
    const files = Array.isArray(file_objs) ? file_objs.filter(Boolean) : [];
    if (files.length === 0) {
        logger.warn(`Telegram onDownloadComplete skipped: no file objects for download ${download.uid}`);
        return;
    }

    const baseURL = utils.getBaseURL();
    const useApiKey = config_api.getConfigItem('ytdl_use_api_key');
    const apiKey = config_api.getConfigItem('ytdl_api_key');

    const cleanupServerFile = async (file, filePath) => {
        if (!deleteAfterSend) return;
        try {
            const files_api = getFilesApi();
            if (file && file.uid) {
                await files_api.deleteFile(file.uid, false);
            }
        } catch (err) {
            logger.warn(`Failed to delete chat-only file ${file && file.uid} via files_api: ${err.message}`);
        }
        if (filePath && fs.existsSync(filePath)) {
            await fs.remove(filePath).catch(() => {});
        }
        logger.info(`Cleaned up server file ${file && file.uid} after chat-only Telegram delivery.`);
    };

    for (const file of files) {
        const filePath = path.isAbsolute(file.path) ? file.path : path.join(__dirname, file.path);
        const fileExists = fs.existsSync(filePath);
        const sizeBytes = fileExists ? fs.statSync(filePath).size : (file.size || 0);
        const sizeLabel = formatBytes(sizeBytes) || 'onbekend';
        const shortTitle = String(file.title || 'Video').substring(0, 200);
        const categoryLine = file.category && file.category.name ? `\n🏷 Categorie: <b>${escapeHtml(file.category.name)}</b>` : '';
        const playerUrl = `${baseURL}/#/player;uid=${encodeURIComponent(file.uid)};type=${file.isAudio ? 'audio' : 'video'}`;
        const directFileUrl = `${baseURL}/api/downloadFile/${encodeURIComponent(file.uid)}${useApiKey && apiKey ? `?apiKey=${encodeURIComponent(apiKey)}` : ''}`;
        const hasValidLinks = !deleteAfterSend && isValidHttpUrl(playerUrl) && isValidHttpUrl(directFileUrl);

        if (!sendInChat) {
            const linkLine = hasValidLinks ? `\n🔗 <a href="${playerUrl}">Openen in speler</a>` : '';
            await active_bot.sendMessage(
                chatId,
                `✅ <b>Download klaar!</b>\n🎬 ${escapeHtml(shortTitle)}\n📦 Formaat: ${escapeHtml(formatLabel || (file.isAudio ? 'Audio' : 'Video'))}\n💾 Grootte: ${sizeLabel}${categoryLine}${linkLine}`,
                { parse_mode: 'HTML', disable_web_page_preview: true }
            ).catch(err => logger.error(`Failed to send Telegram completion message: ${err.message}`));
            continue;
        }

        if (!fileExists) {
            logger.error(`Telegram upload failed: file not found on disk at ${filePath}`);
            await active_bot.sendMessage(
                chatId,
                `⚠️ Download is afgerond, maar het bestand werd niet gevonden op schijf (${shortTitle}).`
            ).catch(err => logger.error(`Failed to send Telegram missing-file notice: ${err.message}`));
            await cleanupServerFile(file, filePath);
            continue;
        }

        if (sizeBytes > TELEGRAM_MAX_FILE_BYTES) {
            logger.info(`Telegram file ${filePath} is ${sizeLabel} (> 50 MB); starting FFmpeg transcode...`);
            const transcodeNotice = deleteAfterSend
                ? `⚙️ <b>${escapeHtml(shortTitle)}</b> is ${sizeLabel} (&gt; 50 MB).\nIk comprimeer nu een Telegram-versie via FFmpeg en verwijder het bestand daarna van de server...`
                : `⚙️ <b>${escapeHtml(shortTitle)}</b> is ${sizeLabel} (&gt; 50 MB).\nIk comprimeer nu een Telegram-versie via FFmpeg en stuur die zo door met een link naar het origineel...`;
            await active_bot.sendMessage(
                chatId,
                transcodeNotice,
                { parse_mode: 'HTML' }
            ).catch(err => logger.error(`Failed to send Telegram transcode notice: ${err.message}`));

            let transcodedPath = null;
            try {
                const transcoded = await exports.transcodeForTelegram(filePath, !!file.isAudio, file.duration);
                transcodedPath = transcoded.outputPath;
                const transcodedSizeLabel = formatBytes(transcoded.sizeBytes) || 'onbekend';
                const transcodedInfo = await probeMediaInfo(transcodedPath);
                if (!transcodedInfo.duration && file.duration) {
                    transcodedInfo.duration = utils.durationStringToNumber(file.duration);
                }

                await active_bot.sendChatAction(chatId, file.isAudio ? 'upload_audio' : 'upload_video').catch(() => {});
                const catTag = !deleteAfterSend && file.category && file.category.name ? ` [${escapeHtml(file.category.name)}]` : '';
                const linksHtml = hasValidLinks
                    ? `\n▶️ <a href="${playerUrl}">Origineel openen</a> | ⬇️ <a href="${directFileUrl}">Origineel downloaden</a>`
                    : '';
                const htmlCaption = `<b>${escapeHtml(shortTitle)}</b>${catTag}\n📦 Telegram-versie: ${transcodedSizeLabel} (Origineel: ${sizeLabel})${linksHtml}`;
                const plainCaption = deleteAfterSend
                    ? `${shortTitle}\nTelegram-versie: ${transcodedSizeLabel} (Origineel: ${sizeLabel})`
                    : `${shortTitle}\nTelegram-versie: ${transcodedSizeLabel} (Origineel: ${sizeLabel})\nOrigineel: ${playerUrl}`;

                logger.info(`Uploading transcoded Telegram media (${transcodedSizeLabel}) to chat ${chatId}...`);
                await sendMediaWithFallback(active_bot, chatId, transcodedPath, !!file.isAudio, file, htmlCaption, plainCaption, transcodedInfo);
                logger.info(`Successfully uploaded transcoded Telegram media for ${file.uid}.`);
            } catch (err) {
                logger.error(`Failed to transcode/upload oversized Telegram file: ${err.message}`);
                const fallbackText = deleteAfterSend
                    ? `⚠️ Comprimeren/versturen naar Telegram voor ${shortTitle} (${sizeLabel}) is mislukt: ${err.message}\nHet tijdelijke bestand is van de server verwijderd.`
                    : `✅ Download klaar: ${shortTitle} (${sizeLabel})\n⚠️ Comprimeren/versturen naar Telegram is mislukt: ${err.message}\nOrigineel openen: ${playerUrl}\nDirect downloaden: ${directFileUrl}`;
                await active_bot.sendMessage(chatId, fallbackText, { disable_web_page_preview: true })
                    .catch(e2 => logger.error(`Failed to send Telegram fallback message: ${e2.message}`));
            } finally {
                if (transcodedPath) {
                    await fs.remove(transcodedPath).catch(() => {});
                }
                await cleanupServerFile(file, filePath);
            }
            continue;
        }

        let cleanupTempPath = null;
        try {
            logger.info(`Preparing downloaded media (${sizeLabel}) for Telegram chat ${chatId}: ${filePath}`);
            await active_bot.sendChatAction(chatId, file.isAudio ? 'upload_audio' : 'upload_video').catch(() => {});
            let uploadPath = filePath;
            let mediaInfo = {
                duration: file.duration ? utils.durationStringToNumber(file.duration) : null,
                width: null,
                height: file.height || null
            };
            if (!file.isAudio) {
                const prepared = await prepareVideoFaststartForTelegram(filePath, file.duration);
                uploadPath = prepared.uploadPath;
                cleanupTempPath = prepared.cleanupPath;
                mediaInfo = prepared.mediaInfo;
            }
            const catTag = !deleteAfterSend && file.category && file.category.name ? ` [${escapeHtml(file.category.name)}]` : '';
            const htmlCaption = `<b>${escapeHtml(shortTitle)}</b>${catTag}`;
            const plainCaption = `${shortTitle}${!deleteAfterSend && file.category && file.category.name ? ` [${file.category.name}]` : ''}`;

            await sendMediaWithFallback(active_bot, chatId, uploadPath, !!file.isAudio, file, htmlCaption, plainCaption, mediaInfo);
            logger.info(`Successfully uploaded Telegram media for ${file.uid}.`);
        } catch (err) {
            logger.error(`Failed to upload downloaded file to Telegram: ${err.message}`);
            const fallbackText = deleteAfterSend
                ? `⚠️ Versturen in Telegram voor ${shortTitle} (${sizeLabel}) mislukte: ${err.message}\nHet tijdelijke bestand is van de server verwijderd.`
                : `✅ Download klaar: ${shortTitle} (${sizeLabel})\n⚠️ Versturen in Telegram mislukte: ${err.message}\nOpenen: ${playerUrl}\nDownloaden: ${directFileUrl}`;
            await active_bot.sendMessage(chatId, fallbackText, { disable_web_page_preview: true })
                .catch(e2 => logger.error(`Failed to send Telegram upload error fallback: ${e2.message}`));
        } finally {
            if (cleanupTempPath) {
                await fs.remove(cleanupTempPath).catch(() => {});
            }
            await cleanupServerFile(file, filePath);
        }
    }

    if (deleteAfterSend && download && download.uid) {
        await db_api.removeRecord('download_queue', { uid: download.uid }).catch(err => {
            logger.warn(`Failed to remove chat-only download_queue entry ${download.uid}: ${err.message}`);
        });
    }
};

exports.onDownloadError = async (download, error_message) => {
    const replyInfo = download && download.options && download.options.telegramReply;
    if (!replyInfo || !active_bot) return;

    await active_bot.sendMessage(
        replyInfo.chatId,
        `❌ <b>Download mislukt</b> voor ${escapeHtml(download.title || download.url)}:\n<code>${escapeHtml(String(error_message || 'Onbekende fout').substring(0, 500))}</code>`,
        { parse_mode: 'HTML' }
    ).catch(err => logger.error(`Failed to send Telegram error reply: ${err.message}`));

    if (replyInfo.deleteAfterSend && download && download.uid) {
        await db_api.removeRecord('download_queue', { uid: download.uid }).catch(() => {});
    }
};

exports.processWebhookUpdate = async (update) => {
    if (!active_bot || !update) return false;
    if (update.callback_query) {
        await exports.handleCallbackQuery(active_bot, update.callback_query);
        return true;
    }
    if (update.message) {
        await exports.handleIncomingMessage(active_bot, update.message);
        return true;
    }
    return false;
};
