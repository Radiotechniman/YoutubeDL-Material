# Grab official multi-arch Deno binary (required by modern yt-dlp EJS YouTube challenge solver)
FROM denoland/deno:bin AS deno-bin

# Fetch TwitchDownloaderCLI
FROM debian:bookworm-slim AS utils
ENV DEBIAN_FRONTEND=noninteractive
COPY docker-utils/fetch-twitchdownloader.sh /tmp/fetch-twitchdownloader.sh
RUN chmod +x /tmp/fetch-twitchdownloader.sh && sh /tmp/fetch-twitchdownloader.sh

# Build Angular 15 frontend (Node 18 is officially supported by Angular 15)
FROM --platform=${BUILDPLATFORM} node:18-bookworm-slim AS frontend
WORKDIR /build
COPY [ "package.json", "package-lock.json", "angular.json", "tsconfig.json", "/build/" ]
COPY [ "src/", "/build/src/" ]
RUN npm install --legacy-peer-deps && \
    npm run build && \
    ls -al /build/backend/public

# Install backend production dependencies on Node 20 LTS
FROM node:20-bookworm-slim AS backend
WORKDIR /app
COPY [ "backend/", "/app/" ]
RUN npm install --omit=dev

# Final runtime image: Node 20 LTS + Python 3 + yt-dlp[default] (with EJS) + Deno + FFmpeg
FROM node:20-bookworm-slim
ARG DEBIAN_FRONTEND=noninteractive

ENV UID=1000
ENV GID=1000
ENV USER=youtube
ENV NO_UPDATE_NOTIFIER=true
ENV PM2_HOME=/app/pm2
ENV ALLOW_CONFIG_MUTATIONS=true
ENV npm_config_cache=/app/.npm
ENV XDG_CACHE_HOME=/app/appdata/.cache
ENV YTDL_USE_SYSTEM_YTDLP=true
ENV YTDL_VENV_PATH=/opt/yt-dlp-venv
ENV PATH="/opt/yt-dlp-venv/bin:${PATH}"

# Replace default node user (UID 1000) with youtube user
RUN userdel -r node 2>/dev/null || true && \
    groupdel node 2>/dev/null || true && \
    groupadd -g $GID $USER && \
    useradd --system -m -g $USER --uid $UID $USER

# Install runtime dependencies: ffmpeg, python3 + venv, atomicparsley, gosu, libicu (for TwitchDownloaderCLI)
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        tzdata \
        gosu \
        ffmpeg \
        atomicparsley \
        python3 \
        python3-venv \
        python3-pip \
        libicu72 \
        libatomic1 && \
    npm install -g pm2 && \
    python3 -m venv /opt/yt-dlp-venv && \
    /opt/yt-dlp-venv/bin/pip install --no-cache-dir --upgrade pip && \
    /opt/yt-dlp-venv/bin/pip install --no-cache-dir --upgrade "yt-dlp[default,curl-cffi]" pycryptodomex certifi && \
    chown -R $UID:$GID /opt/yt-dlp-venv && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Copy Deno JS runtime and TwitchDownloaderCLI
COPY --from=deno-bin /deno /usr/local/bin/deno
COPY --chown=$UID:$GID --from=utils /usr/local/bin/TwitchDownloaderCLI /usr/local/bin/TwitchDownloaderCLI

# Sanity check yt-dlp, deno, and ffmpeg
RUN yt-dlp --version && deno --version && ffmpeg -version | head -n 1

WORKDIR /app
COPY --chown=$UID:$GID --from=backend /app/ /app/
COPY --chown=$UID:$GID --from=frontend /build/backend/public/ /app/public/
RUN chmod +x /app/entrypoint.sh /app/fix-scripts/*.sh

EXPOSE 17442
ENTRYPOINT [ "/app/entrypoint.sh" ]
CMD [ "npm", "start" ]
