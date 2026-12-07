#!/usr/bin/env bash
# =============================================================================
# WOCNB · 热更新清单「原子发布」（CNB release-macos 的 publish-manifest 阶段调用）
#
# # 解决什么问题（2026-12-07 用户反馈）
#
# 过去 tag_push 同时触发 release-macos / release-windows 两条**并行**流水线，
# 各自在 publish-manifest 阶段把「自己平台的条目」合并进 updater-manifest 的
# latest.json。谁的本地脚本先跑完，谁就把 manifest.version 推进到新版本号：
#
#   macOS 先完成 → 清单 version=新版本，但 platforms 只有 darwin-aarch64
#   → Windows 老客户端 check() 看到「有新版本」后按 windows-x86_64 找签名
#   → tauri-plugin-updater 抛 TargetNotFound → 用户看到「检测更新失败」
#
# 这是清单发布**非原子**导致的：版本号和平台集合来自不同流水线的不同时刻。
# 老客户端已经发出去、无法改代码，所以修复必须做在服务端：
#
#   **manifest 的 version 只有在所有预期平台的包和签名都上传到版本 Release
#   之后，才允许推进；在此之前保持现网旧清单（旧客户端认为没更新，不报错）。**
#
# # 本脚本流程
#
#   1) 调用 build_cnb_updater_manifest.py 轮询当前版本 Release 资产，等待：
#        wocnb-{V}-macos-arm64.app.tar.gz      + .sig
#        wocnb-{V}-windows-x64-setup.exe       + .sig
#      两条流水线的 upload 都终态后仍缺资产（连续确认 3 次）→ 判定平台降级，
#      跳过发布（Python 退出码 2），保持现网旧清单；
#   2) 资产齐全后从 Release 资产生成**完整**清单，覆盖上传到固定 tag
#      updater-manifest；
#   3) 上传后回读自校验：version 与两个平台条目都必须存在（带 3 次重试抗 CDN 抖动）。
#
# # 为什么只由 macOS 线发布（Windows 线的 publish-manifest 改为 no-op）
#
# 两条线都写同一份清单会互相覆盖，且 Windows 线的本地合并逻辑正是残缺清单
# 的来源。统一由 macOS 线「等齐 → 生成 → 上传」，Windows 线只负责上传自己的
# 包与签名到版本 Release，发布权唯一化，消除竞态。
#
# # 向下兼容
#
# latest.json 的字段（version / notes / pub_date / platforms）与平台键
# （darwin-aarch64 / windows-x86_64）**完全不变**，老客户端无需任何改动；
# 只是在发布时机上从「各自为政」变成「全平台就绪才推进版本」。
#
# 用法：bash scripts/ci/publish-complete-manifest.sh [VERSION]
#   VERSION 省略时读 APP_VERSION，再退回 src-tauri/tauri.conf.json。
#
# 必需环境变量（CNB 流水线内置）：
#   CNB_TOKEN / CNB_REPO_SLUG(_LOWERCASE) / CNB_BUILD_ID / CNB_API_ENDPOINT
# 可选：MANIFEST_MAX_ATTEMPTS / MANIFEST_INTERVAL_SEC / MANIFEST_GRACE_CHECKS
# 退出码：0=已发布或已确认跳过；1=真实错误
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "$REPO_ROOT"

VERSION="${1:-${APP_VERSION:-}}"
if [ -z "$VERSION" ]; then
  CONF="src-tauri/tauri.conf.json"
  if command -v python3 >/dev/null 2>&1; then
    VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1],encoding="utf-8"))["version"])' "$CONF")"
  else
    VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$CONF" | head -1)"
  fi
fi
if [ -z "$VERSION" ]; then
  echo "错误：无法确定版本号（参数 / APP_VERSION / tauri.conf.json 都没有）" >&2
  exit 1
fi

: "${CNB_TOKEN:?缺少 CNB_TOKEN}"
REPO_SLUG="${CNB_REPO_SLUG_LOWERCASE:-${CNB_REPO_SLUG:-}}"
if [ -z "$REPO_SLUG" ]; then
  echo "错误：缺少 CNB_REPO_SLUG_LOWERCASE / CNB_REPO_SLUG" >&2
  exit 1
fi
REPO_SLUG="$(printf '%s' "$REPO_SLUG" | tr '[:upper:]' '[:lower:]')"

echo "==> [manifest] 目标版本 ${VERSION}（Release tag: v${VERSION}）"
echo "==> [manifest] 等待全平台热更新资产齐全，再原子发布清单"

# ---------------------------------------------------------------------------
# 1) 等齐 + 生成：判定逻辑在独立 Python 模块里，便于单测覆盖竞态分支。
#    退出码 2 = 平台降级/等待超时，保持现网旧清单，本 stage 正常结束。
# ---------------------------------------------------------------------------
set +e
python3 "$SCRIPT_DIR/build_cnb_updater_manifest.py" --version "$VERSION" \
  --slug "$REPO_SLUG" --out manifest-out/latest.json
GEN_RC=$?
set -e
if [ "$GEN_RC" -eq 2 ]; then
  echo "==> [manifest] 本次跳过清单发布，现网旧清单保持不变"
  exit 0
elif [ "$GEN_RC" -ne 0 ]; then
  echo "错误：生成清单失败（退出码 ${GEN_RC}）" >&2
  exit "$GEN_RC"
fi

# ---------------------------------------------------------------------------
# 2) 覆盖上传到固定 tag updater-manifest（release-upload.sh 同名覆盖，URL 恒定）
# ---------------------------------------------------------------------------
CNB_BRANCH=updater-manifest bash scripts/ci/release-upload.sh manifest-out/latest.json

# ---------------------------------------------------------------------------
# 3) 上传后回读自校验（3 次重试抗 CDN 抖动）：version 与两平台缺一不可。
# ---------------------------------------------------------------------------
CHECK_URL="https://cnb.cool/${REPO_SLUG}/-/releases/download/updater-manifest/latest.json"
for attempt in 1 2 3; do
  if python3 "$SCRIPT_DIR/build_cnb_updater_manifest.py" --version "$VERSION" \
      --verify-url "$CHECK_URL"; then
    exit 0
  fi
  echo "==> [manifest] 自校验第 ${attempt}/3 次未通过" >&2
  if [ "$attempt" -lt 3 ]; then
    sleep 10
  fi
done

echo "错误：上传后自校验 3 次均未通过，请检查 updater-manifest Release" >&2
exit 1
