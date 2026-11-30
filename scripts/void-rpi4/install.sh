#!/bin/sh
# One-line installer for EasyCLIProxyAPI on Raspberry Pi 4B running Void Linux (aarch64 glibc) + Cage.
# Usage:
#   curl -fsSL https://github.com/777amp/proxy-gui/releases/latest/download/install-void-rpi4.sh | sudo sh
set -eu

REPO="${PROXY_GUI_REPO:-777amp/proxy-gui}"
INSTALL_DIR="${PROXY_GUI_DIR:-/opt/proxy-gui}"
LAUNCHER_PATH="/usr/local/bin/proxy-gui-cage"
TARGET_CPU="${PROXY_GUI_CPU:-cortex-a72}"

log() {
  printf '[proxy-gui] %s\n' "$*"
}

die() {
  printf '[proxy-gui] ERROR: %s\n' "$*" >&2
  exit 1
}

if [ "$(id -u)" -ne 0 ]; then
  die "Please run as root (e.g. pipe into 'sudo sh')."
fi

ARCH=$(uname -m)
if [ "$ARCH" != "aarch64" ]; then
  die "Unsupported architecture: ${ARCH} (expected aarch64 on Raspberry Pi 4B)."
fi

# Verify Void Linux glibc (not musl).
if command -v xbps-uhelper >/dev/null 2>&1; then
  VOID_ARCH=$(xbps-uhelper arch 2>/dev/null || true)
  case "$VOID_ARCH" in
    *musl*)
      die "Detected Void Linux musl (${VOID_ARCH}). This release targets Void Linux glibc (aarch64)."
      ;;
  esac
elif ldd --version 2>&1 | grep -qi musl; then
  die "Detected musl libc. This release targets Void Linux glibc (aarch64)."
fi

if ! command -v xbps-install >/dev/null 2>&1; then
  die "xbps-install not found. This installer is designed for Void Linux."
fi

log "Installing Void Linux runtime dependencies (Cage, wlr-randr, seatd, WebKitGTK 4.1, Mesa, fonts)..."
xbps-install -Sy \
  cage \
  wlr-randr \
  seatd \
  dbus \
  libwebkit2gtk41 \
  gtk+3 \
  libsoup3 \
  mesa-dri \
  dejavu-fonts-ttf \
  ca-certificates \
  curl \
  tar

# Enable runit services for seatd and dbus if not already linked.
for svc in dbus seatd; do
  if [ -d "/etc/sv/${svc}" ] && [ ! -e "/var/service/${svc}" ]; then
    log "Enabling runit service: ${svc}"
    ln -s "/etc/sv/${svc}" "/var/service/${svc}"
  fi
done

# Set CPU governor to 'performance' on Raspberry Pi 4B so bursty WebKit/input work
# does not stall waiting for cpufreq ramp-up. Skip with PROXY_GUI_CPU_GOV=skip.
if [ "${PROXY_GUI_CPU_GOV:-performance}" != "skip" ] && [ -d /sys/devices/system/cpu/cpu0/cpufreq ]; then
  log "Configuring persistent 'performance' CPU governor runit service..."
  mkdir -p /etc/sv/proxy-gui-cpugov
  cat <<'EOF' > /etc/sv/proxy-gui-cpugov/run
#!/bin/sh
for gov in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
  [ -w "$gov" ] && printf 'performance\n' > "$gov" 2>/dev/null || true
done
if command -v pause >/dev/null 2>&1; then
  exec pause
fi
exec sleep 2147483647
EOF
  chmod 0755 /etc/sv/proxy-gui-cpugov/run
  if [ ! -e /var/service/proxy-gui-cpugov ]; then
    ln -s /etc/sv/proxy-gui-cpugov /var/service/proxy-gui-cpugov
  fi
  for gov in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
    [ -w "$gov" ] && printf 'performance\n' > "$gov" 2>/dev/null || true
  done
fi

# Add the invoking user to seatd / GPU / input groups so Cage can open DRM and input devices.
TARGET_USER="${SUDO_USER:-}"
GROUPS_CHANGED=0
if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ] && id "$TARGET_USER" >/dev/null 2>&1; then
  for grp in _seatd video input render; do
    if getent group "$grp" >/dev/null 2>&1; then
      if ! id -nG "$TARGET_USER" | tr ' ' '\n' | grep -qx "$grp"; then
        log "Adding ${TARGET_USER} to group ${grp}"
        usermod -aG "$grp" "$TARGET_USER"
        GROUPS_CHANGED=1
      fi
    fi
  done
fi

# Resolve latest release tarball URL from GitHub Releases API.
if [ -n "${PROXY_GUI_TAG:-}" ]; then
  API_URL="https://api.github.com/repos/${REPO}/releases/tags/${PROXY_GUI_TAG}"
else
  API_URL="https://api.github.com/repos/${REPO}/releases/latest"
fi

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

log "Fetching release metadata from ${API_URL}..."
RELEASE_JSON="${TMP_DIR}/release.json"
curl -fsSL -H "Accept: application/vnd.github+json" "$API_URL" -o "$RELEASE_JSON"

RELEASE_TAG=$(
  grep -o '"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"' "$RELEASE_JSON" \
    | head -n 1 \
    | sed 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/' || true
)
if [ -n "$RELEASE_TAG" ]; then
  log "Resolved release: ${RELEASE_TAG}"
fi

TARBALL_URL=$(
  grep -o '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*Linux-aarch64-[^"]*'"${TARGET_CPU}"'\.tar\.gz"' "$RELEASE_JSON" \
    | head -n 1 \
    | sed 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/'
)
if [ -z "$TARBALL_URL" ]; then
  # Fallback to any aarch64 tarball in the release.
  TARBALL_URL=$(
    grep -o '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*Linux-aarch64-[^"]*\.tar\.gz"' "$RELEASE_JSON" \
      | head -n 1 \
      | sed 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/'
  )
fi
[ -n "$TARBALL_URL" ] || die "Could not find an aarch64 Raspberry Pi 4 tarball in the release."

CHECKSUMS_URL=$(
  grep -o '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*SHA256SUMS\.txt"' "$RELEASE_JSON" \
    | head -n 1 \
    | sed 's/.*"browser_download_url"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/' || true
)

ARCHIVE_NAME=$(basename "$TARBALL_URL")
ARCHIVE_PATH="${TMP_DIR}/${ARCHIVE_NAME}"

log "Downloading ${ARCHIVE_NAME}..."
curl -fL --progress-bar "$TARBALL_URL" -o "$ARCHIVE_PATH"

if [ -n "$CHECKSUMS_URL" ] && command -v sha256sum >/dev/null 2>&1; then
  log "Verifying SHA-256 checksum..."
  curl -fsSL "$CHECKSUMS_URL" -o "${TMP_DIR}/SHA256SUMS.txt"
  EXPECTED_HASH=$(awk -v file="$ARCHIVE_NAME" '$2 == file || $2 == "*" file { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt")
  if [ -n "$EXPECTED_HASH" ]; then
    ACTUAL_HASH=$(sha256sum "$ARCHIVE_PATH" | awk '{ print $1 }')
    if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
      die "SHA-256 mismatch for ${ARCHIVE_NAME}: expected ${EXPECTED_HASH}, got ${ACTUAL_HASH}"
    fi
    log "Checksum verified."
  fi
fi

log "Extracting to ${INSTALL_DIR}..."
EXTRACT_DIR="${TMP_DIR}/extracted"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR"

EXTRACTED_ROOT=$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)
[ -n "$EXTRACTED_ROOT" ] || die "Unexpected archive layout (missing top-level directory)."

mkdir -p "$INSTALL_DIR"
cp -f "${EXTRACTED_ROOT}/EasyCLIProxyAPI" "${INSTALL_DIR}/EasyCLIProxyAPI"
chmod 0755 "${INSTALL_DIR}/EasyCLIProxyAPI"
cp -f "${EXTRACTED_ROOT}/core-version.txt" "${INSTALL_DIR}/core-version.txt"
cp -f "${EXTRACTED_ROOT}/portable-app.json" "${INSTALL_DIR}/portable-app.json"

# Preserve existing runtime data/plugins in cpa-core while updating the bundled archive.
mkdir -p "${INSTALL_DIR}/cpa-core"
for core_archive in "${EXTRACTED_ROOT}"/cpa-core/CLIProxyAPI_*.tar.gz; do
  if [ -f "$core_archive" ]; then
    cp -f "$core_archive" "${INSTALL_DIR}/cpa-core/"
  fi
done

if [ -f "${EXTRACTED_ROOT}/proxy-gui-cage" ]; then
  install -m 0755 "${EXTRACTED_ROOT}/proxy-gui-cage" "$LAUNCHER_PATH"
else
  die "Bundled proxy-gui-cage launcher missing from archive."
fi

if [ -n "$TARGET_USER" ] && [ "$TARGET_USER" != "root" ] && id "$TARGET_USER" >/dev/null 2>&1; then
  chown -R "${TARGET_USER}:$(id -gn "$TARGET_USER")" "$INSTALL_DIR"
fi

log "Installation complete!"
printf '\n'
if [ "$GROUPS_CHANGED" -eq 1 ]; then
  printf 'NOTE: User %s was added to _seatd/video/input/render groups.\n' "$TARGET_USER"
  printf '      Log out and log back into your TTY once before launching.\n\n'
fi
printf 'Run EasyCLIProxyAPI through Cage from a TTY (defaults to 1080p@60):\n'
printf '  proxy-gui-cage\n\n'
printf 'Optional overrides:\n'
printf '  PROXY_GUI_MODE=native proxy-gui-cage   # keep native monitor resolution (e.g. 1440p)\n'
printf '  PROXY_GUI_RENDER=cpu  proxy-gui-cage   # test Skia CPU rendering\n'
printf '  proxy-gui-cage --software              # disable WebKit DMA-BUF\n'
