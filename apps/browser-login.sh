#!/bin/sh
# Dedicated one-shot login browser. Never point it at the renderer profile.
set -eu
if [ "$(id -u)" = 0 ]; then
    exec setpriv --reuid=nobody --regid=nogroup --clear-groups --no-new-privs --reset-env "$0" "$@"
fi

# Puppeteer's original profile belongs to the container entrypoint user.
# Put both the browser profile and the X authority file under a private home.
umask 077
HOME="$(mktemp -d /tmp/bn-login.XXXXXXXX)"
export HOME
trap 'rm -rf -- "$HOME"' EXIT
export TMPDIR="$HOME"
cd "$HOME"
# Docker's default seccomp policy restricts nested user namespaces.
xvfb-run --auto-servernum --server-args="-screen 0 1280x960x24 -nolisten tcp" \
    /usr/bin/chromium "$@" --user-data-dir="$HOME/profile" --no-sandbox
