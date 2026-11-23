#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
swiftc -parse-as-library -suppress-warnings -emit-module -emit-library -enable-testing \
    -module-name ProfileBroker -emit-module-path "$stage/ProfileBroker.swiftmodule" \
    "$root/ProfileBroker.swift" "$root/AppPrivateInput.swift" -o "$stage/libProfileBroker.dylib"
swiftc -parse-as-library -I "$stage" -L "$stage" -lProfileBroker \
    -Xlinker -rpath -Xlinker "$stage" "$root/ProfileBrokerTests.swift" -o "$stage/test"
"$stage/test"
swiftc -parse-as-library -I "$stage" -L "$stage" -lProfileBroker \
    -Xlinker -rpath -Xlinker "$stage" "$root/AppPrivateInputTests.swift" -o "$stage/test-app-private"
"$stage/test-app-private"
