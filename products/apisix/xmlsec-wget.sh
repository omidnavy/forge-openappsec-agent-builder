#!/bin/sh
set -eu
expected='https://github.com/api7/xmlsec-fork/releases/download/1.2.28/xmlsec1-1.2.28.tar.gz'
for argument in "$@"; do
    if [ "$argument" = "$expected" ]; then
        archive="${FORGE_XMLSEC_ARCHIVE:?FORGE_XMLSEC_ARCHIVE must point to the prepared, pinned XMLSec source archive}"
        test -s "$archive"
        cp "$archive" ./xmlsec1-1.2.28.tar.gz
        exit 0
    fi
done
exec /usr/bin/wget "$@"
