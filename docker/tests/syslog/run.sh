#!/bin/sh
# Sends syslog lines over UDP and TCP to the Fluent Bit files of docker/ and compares what would
# reach LogTide. Runs inside the debug image of Fluent Bit (the version of docker-compose.yml):
#
#   docker run --rm -v "$PWD":/w:ro fluent/fluent-bit:4.2.2-debug sh /w/docker/tests/syslog/run.sh
set -e
here=$(cd "$(dirname "$0")" && pwd)
command -v node >/dev/null || { apt-get update -qq && apt-get install -y -qq --no-install-recommends nodejs >/dev/null; }
for f in fluent-bit.conf parsers.conf map_syslog_level.lua extract_container_id.lua wrap_logs.lua; do
  sed 's/\r$//' "$here/../../$f" > "/fluent-bit/etc/$f"
done
# only to make the test quick
sed -i 's/^\( *Flush *\).*/\11/' /fluent-bit/etc/fluent-bit.conf
exec node "$here/test.mjs"
