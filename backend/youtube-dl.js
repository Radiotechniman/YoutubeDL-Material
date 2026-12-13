const fs = require('fs-extra');
const fetch = require('node-fetch');
const path = require('path');
const execa = require('execa');
const kill = require('tree-kill');

const logger = require('./logger');
const utils = require('./utils');
const CONSTS = require('./consts');
const config_api = require('./config.js');

const is_windows = process.platform === 'win32';

exports.youtubedl_forks = {
    'youtube-dl': {
        'download_url': 'https://github.com/ytdl-org/youtube-dl/releases/latest/download/youtube-dl',
        'tags_url': 'https://api.github.com/repos/ytdl-org/youtube-dl/tags',
        'releases_url': 'https://api.github.com/repos/ytdl-org/youtube-dl/releases/latest'
    },
    'youtube-dlc': {
        'download_url': 'https://github.com/blackjack4494/yt-dlc/releases/latest/download/youtube-dlc',
        'tags_url': 'https://api.github.com/repos/blackjack4494/yt-dlc/tags',
        'releases_url': 'https://api.github.com/repos/blackjack4494/yt-dlc/releases/latest'
    },
    'yt-dlp': {
        'download_url': 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp',
        'tags_url': 'https://api.github.com/repos/yt-dlp/yt-dlp/tags',
        'releases_url': 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest'
    }
}

function useSystemYtDlp(youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    return youtubedl_fork === 'yt-dlp' && process.env.YTDL_USE_SYSTEM_YTDLP === 'true';
}

function getSystemPipPath() {
    if (process.env.YTDL_VENV_PATH) {
        const venv_pip = path.join(process.env.YTDL_VENV_PATH, is_windows ? 'Scripts' : 'bin', is_windows ? 'pip.exe' : 'pip');
        if (fs.existsSync(venv_pip)) return venv_pip;
    }
    return null;
}

exports.runYoutubeDL = async (url, args, customDownloadHandler = null) => {
    const selected_fork = config_api.getConfigItem('ytdl_default_downloader');
    const output_file_path = getYoutubeDLPath(selected_fork);
    if (!useSystemYtDlp(selected_fork) && !fs.existsSync(output_file_path)) {
        await exports.checkForYoutubeDLUpdate();
    }
    let callback = null;
    let child_process = null;
    if (customDownloadHandler) {
        callback = runYoutubeDLCustom(url, args, customDownloadHandler);
    } else {
        ({callback, child_process} = await runYoutubeDLProcess(url, args, selected_fork));
    }

    return {child_process, callback};
}

// Run youtube-dl directly (not cancellable)
const runYoutubeDLCustom = async (url, args, customDownloadHandler) => {
    const downloadHandler = customDownloadHandler;
    return new Promise(resolve => {
        downloadHandler(url, args, {maxBuffer: Infinity}, async function(err, output) {
            const parsed_output = utils.parseOutputJSON(output, err);
            resolve({parsed_output, err});
        });
    });
}

function isCurlTlsError(err) {
    if (!err) return false;
    const msg = `${err.stderr || ''} ${err.message || ''} ${String(err)}`;
    return msg.includes('curl: (35)') || msg.includes('TLSV1_ALERT_INTERNAL_ERROR') || msg.includes('TLS connect error');
}

exports.isCurlTlsError = isCurlTlsError;

// Run youtube-dl in a subprocess (cancellable)
const runYoutubeDLProcess = async (url, args, youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) => {
    const youtubedl_path = getYoutubeDLPath(youtubedl_fork);
    const is_system_binary = useSystemYtDlp(youtubedl_fork);
    if (!is_system_binary && !fs.existsSync(youtubedl_path)) {
        const err = `Could not find path for ${youtubedl_fork} at ${youtubedl_path}`;
        logger.error(err);
        return {child_process: null, callback: Promise.resolve({parsed_output: null, err})};
    }
    const child_process = execa(youtubedl_path, [url, ...args], {maxBuffer: Infinity});
    const callback = new Promise(async resolve => {
        try {
            const {stdout, stderr} = await child_process;
            const parsed_output = utils.parseOutputJSON(stdout ? stdout.trim().split(/\r?\n/) : [], stderr);
            resolve({parsed_output, err: stderr});
        } catch (e) {
            // Automatic TLS fallback when curl_cffi/BoringSSL fails with curl (35) / TLSV1_ALERT_INTERNAL_ERROR
            if (youtubedl_fork === 'yt-dlp' && isCurlTlsError(e) && !args.includes('--impersonate') && !args.includes('--compat-options')) {
                const fallbackVariants = [
                    { label: '--impersonate chrome', extra: ['--impersonate', 'chrome'] },
                    { label: '--compat-options prefer-legacy-http-handler', extra: ['--compat-options', 'prefer-legacy-http-handler'] }
                ];
                let lastErr = e;
                for (const variant of fallbackVariants) {
                    logger.warn(`yt-dlp hit curl/TLS handshake error for ${url}; retrying with ${variant.label}...`);
                    try {
                        const retryRes = await execa(youtubedl_path, [url, ...args, ...variant.extra], {maxBuffer: Infinity});
                        const parsed_output = utils.parseOutputJSON(retryRes.stdout ? retryRes.stdout.trim().split(/\r?\n/) : [], retryRes.stderr);
                        if (parsed_output && parsed_output.length > 0) {
                            logger.info(`yt-dlp TLS fallback (${variant.label}) succeeded for ${url}`);
                            resolve({parsed_output, err: retryRes.stderr});
                            return;
                        }
                    } catch (retryErr) {
                        lastErr = retryErr;
                        if (!isCurlTlsError(retryErr)) break;
                    }
                }
                const parsed_output = utils.parseOutputJSON(null, lastErr);
                resolve({parsed_output, err: lastErr});
                return;
            }
            const parsed_output = utils.parseOutputJSON(null, e);
            resolve({parsed_output, err: e});
        }
    });
    return {child_process, callback};
}

function getYoutubeDLPath(youtubedl_fork = config_api.getConfigItem('ytdl_default_downloader')) {
    if (useSystemYtDlp(youtubedl_fork)) {
        if (process.env.YTDL_SYSTEM_YTDLP_PATH) return process.env.YTDL_SYSTEM_YTDLP_PATH;
        if (process.env.YTDL_VENV_PATH) {
            const venv_bin = path.join(process.env.YTDL_VENV_PATH, is_windows ? 'Scripts' : 'bin', 'yt-dlp' + (is_windows ? '.exe' : ''));
            if (fs.existsSync(venv_bin)) return venv_bin;
        }
        return 'yt-dlp';
    }
    const binary_file_name = youtubedl_fork + (is_windows ? '.exe' : '');
    const binary_path = path.join('appdata', 'bin', binary_file_name);
    return binary_path;
}

exports.getYoutubeDLPath = getYoutubeDLPath;
exports.useSystemYtDlp = useSystemYtDlp;

exports.killYoutubeDLProcess = async (child_process) => {
    kill(child_process.pid, 'SIGKILL');
}

async function getInstalledBinaryVersion(youtubedl_path) {
    try {
        const {stdout} = await execa(youtubedl_path, ['--version']);
        return stdout ? stdout.trim() : null;
    } catch (e) {
        logger.warn(`Failed to query installed version for ${youtubedl_path}: ${e.message}`);
        return null;
    }
}

exports.checkForYoutubeDLUpdate = async () => {
    const selected_fork = config_api.getConfigItem('ytdl_default_downloader');
    const output_file_path = getYoutubeDLPath(selected_fork);
    const is_system = useSystemYtDlp(selected_fork);

    await fs.ensureDir(path.dirname(CONSTS.DETAILS_BIN_PATH));

    let current_app_details = null;
    if (fs.existsSync(CONSTS.DETAILS_BIN_PATH)) {
        try {
            current_app_details = fs.readJSONSync(CONSTS.DETAILS_BIN_PATH);
        } catch (e) {
            logger.warn(`Failed to parse '${CONSTS.DETAILS_BIN_PATH}', regenerating...`);
            current_app_details = null;
        }
    }

    if (!current_app_details || !current_app_details[selected_fork]) {
        const detected_version = is_system ? (await getInstalledBinaryVersion(output_file_path)) : null;
        if (!detected_version) {
            logger.warn(`Failed to get youtube-dl binary details at location '${CONSTS.DETAILS_BIN_PATH}'. Generating file...`);
        }
        updateDetailsJSON(detected_version || CONSTS.OUTDATED_YOUTUBEDL_VERSION, selected_fork, output_file_path);
        current_app_details = fs.readJSONSync(CONSTS.DETAILS_BIN_PATH);
    }

    let current_version = current_app_details[selected_fork]['version'];
    const current_fork = current_app_details[selected_fork]['downloader'];

    if (is_system) {
        const detected_version = await getInstalledBinaryVersion(output_file_path);
        if (detected_version && detected_version !== current_version) {
            current_version = detected_version;
            updateDetailsJSON(detected_version, selected_fork, output_file_path);
        }
    }

    const latest_version = await exports.getLatestUpdateVersion(selected_fork);
    if (!latest_version) {
        // Avoid overwriting a working binary if GitHub API is unreachable or rate-limited
        if (is_system || fs.existsSync(output_file_path)) {
            logger.warn(`Could not determine latest ${selected_fork} version; keeping existing binary (${current_version}).`);
            return;
        }
    }

    const binary_missing = !is_system && !fs.existsSync(output_file_path);
    if (binary_missing || current_fork !== selected_fork || !current_version || (latest_version && current_version !== latest_version)) {
        logger.warn(`Updating ${selected_fork} binary (${current_version} -> ${latest_version || 'latest'})...`);
        await exports.updateYoutubeDL(latest_version);
    }
}

exports.updateYoutubeDL = async (latest_update_version, custom_output_path = null) => {
    const default_downloader = config_api.getConfigItem('ytdl_default_downloader');
    if (useSystemYtDlp(default_downloader) && !custom_output_path) {
        await updateSystemYtDlp(latest_update_version);
        return;
    }
    await fs.ensureDir(path.join('appdata', 'bin'));
    await downloadLatestYoutubeDLBinaryGeneric(default_downloader, latest_update_version, custom_output_path);
}

async function updateSystemYtDlp(expected_version = null) {
    const ytdlp_path = getYoutubeDLPath('yt-dlp');
    const pip_path = getSystemPipPath();
    try {
        if (pip_path) {
            logger.info(`Upgrading system yt-dlp[default,curl-cffi] using ${pip_path}...`);
            await execa(pip_path, ['install', '--no-cache-dir', '--upgrade', 'yt-dlp[default,curl-cffi]', 'certifi'], {maxBuffer: Infinity});
        } else {
            logger.info(`Upgrading system yt-dlp using ${ytdlp_path} -U...`);
            await execa(ytdlp_path, ['-U'], {maxBuffer: Infinity});
        }
        const installed_version = (await getInstalledBinaryVersion(ytdlp_path)) || expected_version || 'unknown';
        updateDetailsJSON(installed_version, 'yt-dlp', ytdlp_path);
        logger.info(`Successfully upgraded system yt-dlp to ${installed_version}`);
    } catch (e) {
        logger.error(`Failed to upgrade system yt-dlp: ${e.message}`);
        if (e.stderr) logger.error(e.stderr);
    }
}

async function downloadLatestYoutubeDLBinaryGeneric(youtubedl_fork, new_version, custom_output_path = null) {
    const file_ext = is_windows ? '.exe' : '';

    // build the URL
    const download_url = `${exports.youtubedl_forks[youtubedl_fork]['download_url']}${file_ext}`;
    const output_path = custom_output_path || getYoutubeDLPath(youtubedl_fork);

    try {
        await utils.fetchFile(download_url, output_path, `${youtubedl_fork} ${new_version || 'latest'}`);
        await fs.chmod(output_path, 0o777);

        const recorded_version = new_version || (await getInstalledBinaryVersion(output_path)) || 'unknown';
        updateDetailsJSON(recorded_version, youtubedl_fork, output_path);
    } catch (e) {
        logger.error(`Failed to download new ${youtubedl_fork} version: ${new_version}`);
        logger.error(e);
        return;
    }
}

exports.getLatestUpdateVersion = async (youtubedl_fork) => {
    const fork_info = exports.youtubedl_forks[youtubedl_fork];
    if (!fork_info) return null;

    const headers = {'User-Agent': 'YoutubeDL-Material'};

    // Prefer /releases/latest (returns tag_name directly), fall back to /tags
    if (fork_info['releases_url']) {
        try {
            const res = await fetch(fork_info['releases_url'], {method: 'GET', headers, timeout: 5000});
            if (res.ok) {
                const json = await res.json();
                if (json && json['tag_name']) {
                    return json['tag_name'];
                }
            }
        } catch (err) {
            logger.verbose(`Failed to fetch releases/latest for ${youtubedl_fork}, falling back to tags.`);
        }
    }

    const tags_url = fork_info['tags_url'];
    try {
        const res = await fetch(tags_url, {method: 'GET', headers, timeout: 5000});
        const json = await res.json();
        if (!json || !Array.isArray(json) || !json[0] || !json[0]['name']) {
            logger.error(`Failed to check ${youtubedl_fork} version for an update.`);
            return null;
        }
        return json[0]['name'];
    } catch (err) {
        logger.error(`Failed to check ${youtubedl_fork} version for an update.`);
        logger.error(err);
        return null;
    }
}

function updateDetailsJSON(new_version, fork, output_path) {
    const file_ext = is_windows ? '.exe' : '';
    fs.ensureDirSync(path.dirname(CONSTS.DETAILS_BIN_PATH));
    let details_json = {};
    if (fs.existsSync(CONSTS.DETAILS_BIN_PATH)) {
        try {
            details_json = fs.readJSONSync(CONSTS.DETAILS_BIN_PATH) || {};
        } catch (e) {
            details_json = {};
        }
    }
    if (!details_json[fork]) details_json[fork] = {};
    const fork_json = details_json[fork];
    fork_json['version'] = new_version;
    fork_json['downloader'] = fork;
    fork_json['path'] = output_path;
    fork_json['exec'] = fork + file_ext;
    fs.writeJSONSync(CONSTS.DETAILS_BIN_PATH, details_json);
}
