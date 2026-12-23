#!/bin/sh
# Sends syslog lines over UDP and TCP to the Fluent Bit files of docker/ and compares what would
# reach LogTide. Runs inside the debug image of Fluent Bit (the version of docker-compose.yml):
#
#   docker run --rm -v "$PWD":/w:ro fluent/fluent-bit:5.2.2-debug sh /w/docker/tests/syslog/run.sh
#
# With "senders" at the end it runs senders.mjs in place of test.mjs: the real rsyslog and syslog-ng,
# set up as the documentation says, while Fluent Bit and LogTide stop for a minute (5 minutes in all).
set -e
here=$(cd "$(dirname "$0")" && pwd)
apt-get update -qq
apt-get install -y -qq --no-install-recommends nodejs luajit >/dev/null
for f in fluent-bit.conf parsers.conf map_syslog_level.lua extract_container_id.lua wrap_logs.lua; do
  sed 's/\r$//' "$here/../../$f" > "/fluent-bit/etc/$f"
done
# only to make the test quick
sed -i 's/^\( *Flush *\).*/\11/' /fluent-bit/etc/fluent-bit.conf

if [ "${1:-}" = senders ]; then
  # The two packages refuse to be installed together: syslog-ng is only unpacked
  apt-get install -y -qq --no-install-recommends rsyslog libivykis0t64 libjson-c5 libnet1 libwrap0 \
    libglib2.0-0t64 libpcre2-8-0 libcap2 >/dev/null
  cd "$(mktemp -d)"
  apt-get download -qq syslog-ng-core
  dpkg -x syslog-ng-core_*.deb /
  exec node "$here/senders.mjs"
fi

failed=0
for zone in Europe/Rome: Europe/Rome:0 Europe/Rome:5.5 Europe/Rome:-5 America/New_York: Asia/Kolkata: : Europe/Rom:; do
  TZ=${zone%:*} SYSLOG_TZ_OFFSET=${zone##*:} luajit "$here/time.lua" /fluent-bit/etc/map_syslog_level.lua || failed=1
done
node "$here/test.mjs" || failed=1
exit $failed
