#!/bin/sh
# Dedicated one-shot login browser. Never point it at the renderer profile.
set -eu
if [ "$(id -u)" = 0 ]; then
    exec setpriv --reuid=nobody --regid=nogroup --clear-groups --no-new-privs -- \
        env -i \
        PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
        TZ="${TZ:-Asia/Shanghai}" \
        LANG="${LANG:-C.UTF-8}" \
        ${HTTP_PROXY:+"HTTP_PROXY=$HTTP_PROXY"} \
        ${HTTPS_PROXY:+"HTTPS_PROXY=$HTTPS_PROXY"} \
        ${ALL_PROXY:+"ALL_PROXY=$ALL_PROXY"} \
        ${NO_PROXY:+"NO_PROXY=$NO_PROXY"} \
        ${http_proxy:+"http_proxy=$http_proxy"} \
        ${https_proxy:+"https_proxy=$https_proxy"} \
        ${all_proxy:+"all_proxy=$all_proxy"} \
        ${no_proxy:+"no_proxy=$no_proxy"} \
        "$0" "$@"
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
if [ "${1:-}" = "--version" ]; then
    xvfb-run --auto-servernum --server-args="-screen 0 1280x960x24 -nolisten tcp" \
        /usr/bin/chromium "$@" --user-data-dir="$HOME/profile" --no-sandbox
else
    xvfb-run --auto-servernum --server-args="-screen 0 1280x960x24 -nolisten tcp" \
        sh -c '
            matchbox-window-manager -use_titlebar no >/dev/null 2>&1 3>&- 4>&- &
            wm_pid=$!
            trap "kill $wm_pid 2>/dev/null || true; wait $wm_pid 2>/dev/null || true" EXIT INT TERM
            /usr/bin/chromium "$@"
        ' _ "$@" --user-data-dir="$HOME/profile" --no-sandbox
fi
