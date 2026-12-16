#!/bin/bash
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
    echo 'fnprint must run as a non-root user' >&2
    exit 1
fi

umask 077
export HOME="$TRIM_PKGVAR"
export FNPRINT_CUPS_ROOT="$TRIM_PKGVAR/cups"
export FNPRINT_CUPS_RUN=/run/fnprint
export CUPS_SERVER="$FNPRINT_CUPS_RUN/cups.sock"
mkdir -p "$FNPRINT_CUPS_ROOT"/{etc,spool,cache,tmp} "$FNPRINT_CUPS_RUN"
chmod 0700 "$FNPRINT_CUPS_ROOT"
export TMPDIR="$FNPRINT_CUPS_ROOT/tmp"

# Avahi checks its configured account against the runtime directory owner.
uid="$(id -u)"
gid="$(id -g)"
awk -F: -v uid="$uid" '$1 != "avahi" && $3 != uid' /etc/passwd > /run/avahi-daemon/passwd
awk -F: '$1 != "avahi"' /etc/group > /run/avahi-daemon/group
printf 'avahi:x:%s:%s::%s:/usr/sbin/nologin\n' "$uid" "$gid" "$HOME" >> /run/avahi-daemon/passwd
printf 'avahi:x:%s:\n' "$gid" >> /run/avahi-daemon/group
export NSS_WRAPPER_PASSWD=/run/avahi-daemon/passwd NSS_WRAPPER_GROUP=/run/avahi-daemon/group
export LD_PRELOAD="$(dpkg-query -L libnss-wrapper | awk '/\/libnss_wrapper\.so$/ { print; exit }')"

cat > "$FNPRINT_CUPS_ROOT/etc/cups-files.conf" <<EOF
ServerRoot $FNPRINT_CUPS_ROOT/etc
StateDir $FNPRINT_CUPS_RUN
CacheDir $FNPRINT_CUPS_ROOT/cache
RequestRoot $FNPRINT_CUPS_ROOT/spool
TempDir $FNPRINT_CUPS_ROOT/tmp
Printcap $FNPRINT_CUPS_RUN/printcap
AccessLog /dev/null
ErrorLog stderr
PageLog stderr
EOF
cat > "$FNPRINT_CUPS_ROOT/etc/cupsd.conf" <<EOF
Listen $CUPS_SERVER
Browsing No
DefaultShared No
WebInterface No
DirtyCleanInterval 0
PageLogFormat %p %j %T %a %{job-impressions-completed} %{job-media-sheets-completed}
<Location />
  Order deny,allow
  Allow localhost
</Location>
<Policy default>
  JobPrivateAccess @OWNER
  JobPrivateValues default
  SubscriptionPrivateAccess @OWNER
  SubscriptionPrivateValues default
  <Limit All>
    Order deny,allow
    Allow localhost
  </Limit>
</Policy>
EOF

export DBUS_SYSTEM_BUS_ADDRESS="unix:path=$FNPRINT_CUPS_RUN/dbus.sock"
rm -f "$FNPRINT_CUPS_RUN/dbus.sock"
dbus_pid="$(dbus-daemon --session --address="$DBUS_SYSTEM_BUS_ADDRESS" --fork --print-pid)"
cat > "$FNPRINT_CUPS_ROOT/etc/avahi.conf" <<EOF
[server]
enable-dbus=yes
[publish]
disable-publishing=yes
EOF
avahi-daemon --no-drop-root --no-chroot --no-rlimits -f "$FNPRINT_CUPS_ROOT/etc/avahi.conf" &
avahi_pid=$!

/usr/sbin/cupsd -f -c "$FNPRINT_CUPS_ROOT/etc/cupsd.conf" -s "$FNPRINT_CUPS_ROOT/etc/cups-files.conf" &
cups_pid=$!
web_pid=
cleanup() {
    trap - EXIT TERM INT
    if [ -n "$web_pid" ]; then
        kill "$web_pid" 2>/dev/null || true
        wait "$web_pid" 2>/dev/null || true
    fi
    kill "$cups_pid" 2>/dev/null || true
    wait "$cups_pid" 2>/dev/null || true
    kill "$avahi_pid" "$dbus_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' TERM INT

for _ in {1..50}; do
    if lpstat -r >/dev/null 2>&1; then break; fi
    kill -0 "$cups_pid"
    sleep .1
done
lpstat -r >/dev/null
chmod 0600 "$CUPS_SERVER"
node /opt/fnprint/server/server.mjs &
web_pid=$!
wait -n "$cups_pid" "$web_pid"
