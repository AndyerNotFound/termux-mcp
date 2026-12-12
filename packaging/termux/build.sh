#!/usr/bin/env bash
# Usage: build.sh <Rust target> <binary> <output directory> <vX.Y.Z[-rc.N]>
set -euo pipefail
umask 022
export LC_ALL=C
repo=$(cd -- "$(dirname -- "$0")/../.." && pwd -P)
target=$1 binary=$2 out=$3 tag=$4
case "$target" in
  aarch64-linux-android) arch=aarch64; machine=AArch64; loader=linker64 ;;
  armv7-linux-androideabi) arch=arm; machine=ARM; loader=linker ;;
  x86_64-linux-android) arch=x86_64; machine='Advanced Micro Devices X86-64'; loader=linker64 ;;
  *) echo 'Unsupported Android target' >&2; exit 2 ;;
esac
[[ $tag =~ ^v([0-9]+\.[0-9]+\.[0-9]+)(-(rc|dev)\.[0-9]+)?$ ]] || exit 2
base=${BASH_REMATCH[1]}
[[ $base == "$(sed -n 's/^version = "\([^"]*\)"$/\1/p' "$repo/Cargo.toml")" ]] || exit 2
version=${tag#v}
version=${version/-/\~}
dpkg --validate-version "$version"
[[ $(readelf -h "$binary" | sed -n 's/^ *Machine: *//p') == "$machine" ]]
readelf -l "$binary" | grep -F "[Requesting program interpreter: /system/bin/$loader]"
mkdir -p "$out"
work=$(mktemp -d)
prefix=data/data/com.termux/files/usr
root="$work/pkg"
package="$out/termux-mcp_${arch}.deb"
mkdir -p "$root/DEBIAN" "$root/$prefix/bin" "$root/$prefix/share/doc/termux-mcp"
chmod 755 "$root/DEBIAN"
install -m 0755 "$binary" "$root/$prefix/bin/termux-mcp"
ln -s termux-mcp "$root/$prefix/bin/mcptcl"
install -m 0755 "$repo/packaging/termux/preinst" "$root/DEBIAN/preinst"
install -m 0644 "$repo/LICENSE" "$root/$prefix/share/doc/termux-mcp/copyright"
cat > "$root/DEBIAN/control" <<CONTROL
Package: termux-mcp
Version: $version
Architecture: $arch
Maintainer: AndyerNotFound <AndyerNotFound@users.noreply.github.com>
Homepage: https://github.com/AndyerNotFound/termux-mcp
Section: utils
Priority: optional
Installed-Size: $(du -sk "$root/$prefix" | cut -f1)
Description: Authenticated local Model Context Protocol server and client for Termux
 Run mcptcl server to start in the background, then mcptcl client list.
 Use mcptcl server status, stop or restart to manage the service.
CONTROL
# Termux uses x86_64, not Debian's amd64. GNU dpkg may warn about the '_'.
dpkg-deb --root-owner-group -Zxz --build "$root" "$package"
[[ $(dpkg-deb -f "$package" Package) == termux-mcp ]]
[[ $(dpkg-deb -f "$package" Version) == "$version" ]]
[[ $(dpkg-deb -f "$package" Architecture) == "$arch" ]]
# Compare the unpacked payload with the CI executable, not just control fields.
dpkg-deb -x "$package" "$work/check"
cmp "$binary" "$work/check/$prefix/bin/termux-mcp"
[[ -x "$work/check/$prefix/bin/termux-mcp" ]]
[[ $(find "$work/check" ! -type d | wc -l) -eq 3 ]]
[[ $(readlink "$work/check/$prefix/bin/mcptcl") == termux-mcp ]]
[[ "$work/check/$prefix/bin/mcptcl" -ef "$work/check/$prefix/bin/termux-mcp" ]]
dpkg-deb --ctrl-tarfile "$package" | tar -xOf - ./preinst | cmp - "$repo/packaging/termux/preinst"
cmp "$repo/LICENSE" "$work/check/$prefix/share/doc/termux-mcp/copyright"
rm -- "$root/DEBIAN/control" "$root/DEBIAN/preinst"
rmdir "$root/DEBIAN"
for dir in "$root" "$work/check"; do
  rm -- "$dir/$prefix/bin/mcptcl" "$dir/$prefix/bin/termux-mcp" "$dir/$prefix/share/doc/termux-mcp/copyright"
  (cd "$dir" && rmdir "$prefix/bin" && rmdir -p "$prefix/share/doc/termux-mcp")
  rmdir "$dir"
done
rmdir "$work"
