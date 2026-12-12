#!/usr/bin/env bash
# Validate the exact six release payloads and produce a portable checksum list.
set -euo pipefail
cd "$1"
tag=$2
[[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-(rc|dev)\.[0-9]+)?$ ]] || exit 2
version=${tag#v}
version=${version/-/\~}
files=()
for entry in aarch64:aarch64-linux-android arm:armv7-linux-androideabi x86_64:x86_64-linux-android; do
  arch=${entry%%:*}
  deb=termux-mcp_${arch}.deb
  archive=termux-mcp-${entry#*:}.tar.gz
  for f in "$deb" "$archive"; do [[ -f $f && ! -L $f && -s $f ]]; done
  [[ $(dpkg-deb -f "$deb" Package) == termux-mcp ]]
  [[ $(dpkg-deb -f "$deb" Architecture) == "$arch" ]]
  [[ $(dpkg-deb -f "$deb" Version) == "$version" ]]
  deb_sha=$(dpkg-deb --fsys-tarfile "$deb" | tar -xOf - ./data/data/com.termux/files/usr/bin/termux-mcp | sha256sum)
  tar_sha=$(tar -xOzf "$archive" termux-mcp | sha256sum)
  [[ $deb_sha == "$tar_sha" ]]
  files+=("$deb" "$archive")
done
sha256sum "${files[@]}" > SHA256SUMS
sha256sum --check SHA256SUMS
