#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
SCREEN_RES="${RAKAZO_GUI_RESOLUTION:-1280x800x24}"

# Configure Fluxbox to use solid slate background without invoking external wallpaper popups.
mkdir -p "${HOME:-/root}/.fluxbox"
if [ ! -f "${HOME:-/root}/.fluxbox/init" ]; then
  cat > "${HOME:-/root}/.fluxbox/init" <<'EOF'
session.screen0.rootCommand: xsetroot -solid "#0f172a"
session.screen0.workspaces: 1
session.screen0.toolbar.visible: true
session.styleOverlay: ~/.fluxbox/overlay
EOF
fi
if [ ! -f "${HOME:-/root}/.fluxbox/overlay" ]; then
  cat > "${HOME:-/root}/.fluxbox/overlay" <<'EOF'
background: flat
background.color: #0f172a
EOF
fi

# Start virtual X11 display
Xvfb "$DISPLAY" -screen 0 "$SCREEN_RES" -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
for _ in $(seq 1 30); do
  if [ -S "/tmp/.X11-unix/X${DISPLAY#:}" ]; then
    break
  fi
  sleep 0.1
done

xsetroot -solid "#0f172a" >/dev/null 2>&1 || true

# Lightweight window manager
fluxbox >/tmp/fluxbox.log 2>&1 &

# VNC server bound strictly to container loopback
x11vnc -display "$DISPLAY" -forever -shared -nopw -localhost -rfbport 5900 >/tmp/x11vnc.log 2>&1 &

# noVNC WebSocket bridge on port 6080
websockify --web=/usr/share/novnc 6080 localhost:5900 >/tmp/novnc.log 2>&1 &

exec /usr/local/bin/rakazo-daemon start --foreground
