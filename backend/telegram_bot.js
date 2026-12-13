const fs = require('fs-extra');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const execa = require('execa');

const config_api = require('./config');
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
let custom_transcoder = null;

function getDownloader() {
    if (!downloader_ref) {
        downloader_ref = require('./downloader');
    }
    return downloader_ref;
}

// Allow injecting downloader / transcoder in tests
exports.setDownloader = (customDownloader) => {
    downloader_ref = customDownloader;
};

exports.setTranscoder = (fn) => {
    custom_transcoder = fn;
};

async function probeDurationSeconds(filePath) {
    try {
        const { stdout } = await execa('ffprobe', [
            '-v', 'error',
            '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1',
            filePath
        ]);
        const parsed = parseFloat((stdout || '').trim());
        return !isNaN(parsed) && parsed > 0 ? parsed : null;
    } catch (err) {
        logger.warn(`ffprobe duration lookup failed for ${filePath}: ${err.message}`);
        return null;
    }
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
        durationSec = await probeDurationSeconds(inputPath);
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
        `🔍 Formaten ophalen voor:\n${escapeHtml(url)}`,
        { parse_mode: 'HTML', disable_web_page_preview: true }
    );

    const downloader_api = getDownloader();
    const isExplicitPlaylist = url.includes('/playlist?') || url.includes('/playlist/');
    const infoArgs = isExplicitPlaylist ? [] : ['--no-playlist'];
    const infoList = await downloader_api.getVideoInfoByURL(url, infoArgs);

    if (!infoList || infoList.length === 0) {
        await bot.editMessageText(
            `❌ Kon geen video-informatie ophalen voor:\n${escapeHtml(url)}`,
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
            ? `\n\nℹ️ <i>Geschatte grootte (${formatBytes(chosen.estimatedBytes)}) is boven de 50 MB Telegram-limiet. Als je kiest voor sturen in chat, comprimeer ik automatisch een Telegram-versie via FFmpeg en stuur die mee met een link naar het origineel.</i>`
            : '';

        await bot.editMessageText(
            `🎬 <b>${escapeHtml(session.title)}</b>\n📦 Formaat: <b>${escapeHtml(chosen.shortLabel)}</b>\n\nWil je het bestand ook direct in deze Telegram-chat ontvangen?${sizeWarning}`,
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
        const sendInChat = parts[3] === '1';
        const chosen = session.formatOptions[formatIdx];
        if (!chosen) {
            await bot.answerCallbackQuery(query.id, { text: 'Ongeldig formaat.' }).catch(() => {});
            return;
        }

        sessions.delete(sessionId);
        await bot.answerCallbackQuery(query.id, { text: 'Download gestart!' }).catch(() => {});

        await bot.editMessageText(
            `⏳ <b>Download gestart...</b>\n🎬 ${escapeHtml(session.title)}\n📦 Formaat: <b>${escapeHtml(chosen.shortLabel)}</b>\n📤 Sturen in chat: <b>${sendInChat ? 'Ja' : 'Nee'}</b>`,
            { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' }
        );

        const downloader_api = getDownloader();
        const options = {
            maxHeight: chosen.maxHeight || undefined,
            telegramReply: {
                chatId: chatId,
                messageId: messageId,
                sendInChat: sendInChat,
                formatLabel: chosen.shortLabel
            }
        };

        await downloader_api.createDownload(session.url, chosen.type, options);
    }
};

exports.onDownloadComplete = async (download, file_objs) => {
    const replyInfo = download && download.options && download.options.telegramReply;
    if (!replyInfo || !active_bot) return;

    const { chatId, sendInChat, formatLabel } = replyInfo;
    const files = Array.isArray(file_objs) ? file_objs.filter(Boolean) : [];
    if (files.length === 0) return;

    const baseURL = utils.getBaseURL();
    const useApiKey = config_api.getConfigItem('ytdl_use_api_key');
    const apiKey = config_api.getConfigItem('ytdl_api_key');

    for (const file of files) {
        const filePath = path.isAbsolute(file.path) ? file.path : path.join(__dirname, file.path);
        const fileExists = fs.existsSync(filePath);
        const sizeBytes = fileExists ? fs.statSync(filePath).size : (file.size || 0);
        const sizeLabel = formatBytes(sizeBytes) || 'onbekend';
        const categoryLine = file.category && file.category.name ? `\n🏷 Categorie: <b>${escapeHtml(file.category.name)}</b>` : '';
        const playerUrl = `${baseURL}/#/player;uid=${encodeURIComponent(file.uid)};type=${file.isAudio ? 'audio' : 'video'}`;
        const directFileUrl = `${baseURL}/api/downloadFile/${encodeURIComponent(file.uid)}${useApiKey && apiKey ? `?apiKey=${encodeURIComponent(apiKey)}` : ''}`;

        if (!sendInChat) {
            await active_bot.sendMessage(
                chatId,
                `✅ <b>Download klaar!</b>\n🎬 ${escapeHtml(file.title)}\n📦 Formaat: ${escapeHtml(formatLabel || (file.isAudio ? 'Audio' : 'Video'))}\n💾 Grootte: ${sizeLabel}${categoryLine}\n🔗 <a href="${playerUrl}">Openen in speler</a>`,
                { parse_mode: 'HTML', disable_web_page_preview: true }
            ).catch(err => logger.error(`Failed to send Telegram completion message: ${err.message}`));
            continue;
        }

        if (!fileExists) {
            await active_bot.sendMessage(
                chatId,
                `⚠️ Download is afgerond, maar bestand kon niet worden gevonden op schijf voor <b>${escapeHtml(file.title)}</b>.`,
                { parse_mode: 'HTML' }
            ).catch(() => {});
            continue;
        }

        if (sizeBytes > TELEGRAM_MAX_FILE_BYTES) {
            await active_bot.sendMessage(
                chatId,
                `⚙️ <b>${escapeHtml(file.title)}</b> is ${sizeLabel} (&gt; 50 MB).\nIk comprimeer nu een Telegram-versie via FFmpeg en stuur die zo door met een link naar het origineel...`,
                { parse_mode: 'HTML' }
            ).catch(() => {});

            let transcodedPath = null;
            try {
                const transcoded = await exports.transcodeForTelegram(filePath, !!file.isAudio, file.duration);
                transcodedPath = transcoded.outputPath;
                const transcodedSizeLabel = formatBytes(transcoded.sizeBytes) || 'onbekend';

                await active_bot.sendChatAction(chatId, file.isAudio ? 'upload_audio' : 'upload_video').catch(() => {});
                const catTag = file.category && file.category.name ? ` [${escapeHtml(file.category.name)}]` : '';
                const caption = `<b>${escapeHtml(file.title)}</b>${catTag}\n📦 Telegram-versie: ${transcodedSizeLabel} (Origineel: ${sizeLabel})\n▶️ <a href="${playerUrl}">Origineel openen</a> | ⬇️ <a href="${directFileUrl}">Origineel downloaden</a>`.substring(0, 1024);

                const stream = fs.createReadStream(transcodedPath);
                const fileOptions = {
                    filename: path.basename(filePath),
                    contentType: file.isAudio ? 'audio/mpeg' : 'video/mp4'
                };

                if (file.isAudio) {
                    await active_bot.sendAudio(chatId, stream, { caption, parse_mode: 'HTML', title: file.title, performer: file.uploader || undefined }, fileOptions);
                } else {
                    await active_bot.sendVideo(chatId, stream, { caption, parse_mode: 'HTML', supports_streaming: true }, fileOptions);
                }
            } catch (err) {
                logger.error(`Failed to transcode/upload oversized Telegram file: ${err.message}`);
                await active_bot.sendMessage(
                    chatId,
                    `✅ <b>Download klaar!</b>\n🎬 ${escapeHtml(file.title)}\n💾 Grootte: ${sizeLabel}${categoryLine}\n\n⚠️ Comprimeren/versturen naar Telegram is mislukt (${escapeHtml(err.message)}).\n⬇️ <a href="${directFileUrl}">Origineel downloaden</a>\n▶️ <a href="${playerUrl}">Origineel openen in speler</a>`,
                    { parse_mode: 'HTML', disable_web_page_preview: true }
                ).catch(() => {});
            } finally {
                if (transcodedPath) {
                    await fs.remove(transcodedPath).catch(() => {});
                }
            }
            continue;
        }

        try {
            await active_bot.sendChatAction(chatId, file.isAudio ? 'upload_audio' : 'upload_video').catch(() => {});
            const caption = `${file.title}${file.category && file.category.name ? ` [${file.category.name}]` : ''}`.substring(0, 1024);
            const stream = fs.createReadStream(filePath);
            const fileOptions = {
                filename: path.basename(filePath),
                contentType: file.isAudio ? 'audio/mpeg' : 'video/mp4'
            };

            if (file.isAudio) {
                await active_bot.sendAudio(chatId, stream, { caption, title: file.title, performer: file.uploader || undefined }, fileOptions);
            } else {
                await active_bot.sendVideo(chatId, stream, { caption, supports_streaming: true }, fileOptions);
            }
        } catch (err) {
            logger.error(`Failed to upload downloaded file to Telegram: ${err.message}`);
            await active_bot.sendMessage(
                chatId,
                `✅ <b>Download klaar</b>, maar versturen in Telegram mislukte (${escapeHtml(err.message)}).\n⬇️ <a href="${directFileUrl}">Direct downloaden</a>\n▶️ <a href="${playerUrl}">Openen in speler</a>`,
                { parse_mode: 'HTML', disable_web_page_preview: true }
            ).catch(() => {});
        }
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
