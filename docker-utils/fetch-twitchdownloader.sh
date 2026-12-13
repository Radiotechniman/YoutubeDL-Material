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
echo "(1/5) READY - Install unzip, curl, jq, libicu72"
apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip curl jq libicu72
VERSION=$(curl --silent "https://api.github.com/repos/lay295/TwitchDownloader/releases" | jq -r --arg arch "$ARCH" '[.[] | select(.assets | length > 0) | select(.assets[].name | contains("CLI") and contains($arch))] | max_by(.published_at) | .tag_name')
echo "(2/5) DOWNLOAD - Acquire TwitchDownloaderCLI $VERSION"
curl -fL -o /tmp/twitchdownloader.zip \
    --connect-timeout 10 \
    --max-time 120 \
    --retry 5 \
    --retry-delay 2 \
    --retry-max-time 60 \
    "https://github.com/lay295/TwitchDownloader/releases/download/$VERSION/TwitchDownloaderCLI-$VERSION-$ARCH.zip"
unzip -o /tmp/twitchdownloader.zip -d /tmp/twitchdownloader
chmod +x /tmp/twitchdownloader/TwitchDownloaderCLI
echo "(3/5) Smoke test"
/tmp/twitchdownloader/TwitchDownloaderCLI --help >/dev/null
cp /tmp/twitchdownloader/TwitchDownloaderCLI /usr/local/bin/TwitchDownloaderCLI
rm -rf /tmp/twitchdownloader /tmp/twitchdownloader.zip
