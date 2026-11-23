#!/bin/sh
# Install the native private input helper after verifying the new build.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
out="$root/data/private-bin"
mkdir -p "$out"
stage=$(mktemp -d "$out/build.XXXXXX")
trap 'rm -rf "$stage"' EXIT
swiftc -parse-as-library -O -suppress-warnings -framework AppKit \
    "$root/scripts/private/ProfileBroker.swift" "$root/scripts/private/AppPrivateInput.swift" -o "$stage/pa-profile"
codesign --force --sign "${PA_PROFILE_SIGN_IDENTITY:--}" --identifier local.personal-agent.profile --options runtime "$stage/pa-profile"
codesign --verify --strict "$stage/pa-profile"
chmod 700 "$stage/pa-profile"
mv -f "$stage/pa-profile" "$out/pa-profile"
