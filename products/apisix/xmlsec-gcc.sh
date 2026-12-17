#!/bin/sh
set -eu

for argument in "$@"; do
    if [ "$argument" = "src/lua_saml.c" ]; then
        exec /usr/bin/gcc -include /opt/forge/xmlsec-compat.h "$@"
    fi
done

exec /usr/bin/gcc "$@"
