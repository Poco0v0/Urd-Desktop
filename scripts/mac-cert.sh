#!/bin/bash
# 把 macOS 签名证书导入一个临时钥匙串，之后 codesign 和 Tauri 按证书名就能找到它。
# 不把 APPLE_CERTIFICATE 直接交给 Tauri：它自己导入时只认「Developer ID Application:」这类苹果发的证书名，
# 自签证书会报 failed to resolve signing identity。
#
# 用法：
#   APPLE_CERTIFICATE=<p12 的 base64> APPLE_CERTIFICATE_PASSWORD=<密码> scripts/mac-cert.sh add <钥匙串路径>
#   scripts/mac-cert.sh remove <钥匙串路径>
set -euo pipefail

action="$1"
keychain="$2"

# 现有的钥匙串搜索列表，一行一个，去掉要增删的这一个
others=()
while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line//\"/}"
  if [ -n "$line" ] && [ "$line" != "$keychain" ]; then others+=("$line"); fi
done < <(security list-keychains -d user)

if [ "$action" = remove ]; then
  security list-keychains -d user -s "${others[@]}"
  security delete-keychain "$keychain"
  exit
fi

p12="$(mktemp)"
trap 'rm -f "$p12"' EXIT
printf '%s' "$APPLE_CERTIFICATE" | base64 -D > "$p12"

password="$(uuidgen)"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -t 7200 -u "$keychain"
security unlock-keychain -p "$password" "$keychain"
security import "$p12" -f pkcs12 -k "$keychain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
# 不加这句，codesign 取私钥时会弹窗，发版机上就一直卡着
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain" > /dev/null
security list-keychains -d user -s "${others[@]}" "$keychain"
