#!/bin/sh
set -eu

case $(uname -m) in
  x86_64)
    ARCH=Linux-x64;;
  aarch64)
    ARCH=LinuxArm64;;
  armhf|armv7|armv7l)
    ARCH=LinuxArm;;
  *)
    echo "Unsupported architecture: $(uname -m)"
    exit 1
esac

echo "(INFO) Architecture detected: $ARCH"
apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip curl libicu72

# Resolve latest release tag via HTML redirect (avoids unauthenticated GitHub API rate limits)
EFFECTIVE_URL=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/lay295/TwitchDownloader/releases/latest" || true)
VERSION=$(printf '%s' "$EFFECTIVE_URL" | sed 's#.*/tag/##')
echo "(INFO) Resolved TwitchDownloader latest tag: ${VERSION:-unknown}"

DOWNLOADED=false
for URL in \
  "https://github.com/lay295/TwitchDownloader/releases/download/${VERSION}/TwitchDownloaderCLI-${VERSION}-${ARCH}.zip" \
  "https://github.com/lay295/TwitchDownloader/releases/download/${VERSION}/TwitchDownloaderCLI-${ARCH}.zip" \
  "https://github.com/lay295/TwitchDownloader/releases/latest/download/TwitchDownloaderCLI-${ARCH}.zip"
do
  [ -z "$VERSION" ] && case "$URL" in */download//*) continue;; esac
  echo "(INFO) Trying $URL"
  if curl -fL -o /tmp/twitchdownloader.zip \
      --connect-timeout 10 \
      --max-time 120 \
      --retry 3 \
      --retry-delay 2 \
      "$URL"; then
    DOWNLOADED=true
    break
  fi
done

if [ "$DOWNLOADED" = "true" ]; then
  unzip -o /tmp/twitchdownloader.zip -d /tmp/twitchdownloader
  chmod +x /tmp/twitchdownloader/TwitchDownloaderCLI
  cp /tmp/twitchdownloader/TwitchDownloaderCLI /usr/local/bin/TwitchDownloaderCLI
  rm -rf /tmp/twitchdownloader /tmp/twitchdownloader.zip
  echo "(INFO) TwitchDownloaderCLI installed successfully."
else
  echo "(WARN) Could not download TwitchDownloaderCLI; creating non-fatal stub so build continues."
  printf '#!/bin/sh\necho "TwitchDownloaderCLI is not installed in this image" >&2\nexit 1\n' > /usr/local/bin/TwitchDownloaderCLI
  chmod +x /usr/local/bin/TwitchDownloaderCLI
fi
