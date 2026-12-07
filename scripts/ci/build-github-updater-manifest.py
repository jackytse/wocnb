#!/usr/bin/env python3
# =============================================================================
# WOCNB · GitHub Release → updater manifest（latest.json）串行聚合
#
# 背景（2026-12-07 rc.65 事故）：
#   tauri-action 的 includeUpdaterJson 让四个 matrix job 并发「读现有 latest.json
#   → 合并自己平台 → 删除旧附件 → 重传」。GitHub 允许同一 tag 存在多个 Release，
#   并发 getOrCreateRelease 会裂成多个 Release，manifest 被各写一半（rc.65 的
#   v0.1.0-rc.65 就裂成 472160071 / 472160073，下载到的只有 7 个平台键，
#   缺 darwin-aarch64）。
#
# 本脚本把聚合搬到本地串行执行：输入是版本 Release 的所有 .sig 附件（已下载到
# 本地目录）与该 Release 的 assets 元数据 JSON，输出完整的 latest.json。
# 这样不依赖 tauri-action 的并发时序，缺关键平台直接非零退出（宁可发版失败，
# 不发残缺清单让现网客户端更新失败）。
#
# 平台键与 tauri-action v0 的 upload-version-json.ts 保持一致：
#   WOCNB_aarch64.app.tar.gz.sig      → darwin-aarch64, darwin-aarch64-app
#   WOCNB_x64.app.tar.gz.sig          → darwin-x86_64, darwin-x86_64-app
#   WOCNB_<ver>_x64-setup.exe.sig     → windows-x86_64, windows-x86_64-nsis
#   WOCNB_<ver>_amd64.AppImage.sig    → linux-x86_64, linux-x86_64-appimage
#   WOCNB_<ver>_amd64.deb.sig         → linux-x86_64-deb
#
# 用法：
#   build-github-updater-manifest.py <version> <sig_dir> <assets_json> <out>
#   assets_json 形如 [{"name": "...", "browser_download_url": "..."}]（gh release
#   view --json assets 的 assets 字段，用 python 提前剥掉外层）。
# =============================================================================
import glob
import json
import os
import sys
from datetime import datetime, timezone

# 客户端 updater 必需的三大平台：缺任意一个都必须失败，不能静默发布残缺清单。
REQUIRED_PLATFORMS = ('darwin-aarch64', 'darwin-x86_64', 'windows-x86_64')


def main() -> None:
    if len(sys.argv) != 5:
        print(
            '用法: build-github-updater-manifest.py <version> <sig_dir> <assets_json> <out>',
            file=sys.stderr,
        )
        sys.exit(1)

    version, sig_dir, assets_json_path, out_path = sys.argv[1:5]

    with open(assets_json_path, encoding='utf-8') as f:
        assets = json.load(f)
    url_by_name = {
        a['name']: a.get('browser_download_url') or a.get('url')
        for a in assets
    }

    platforms: dict[str, dict[str, str]] = {}

    def add_platform(keys: tuple[str, ...], pattern: str) -> None:
        """按文件名模式找 .sig，读取原文，关联到对应更新包 URL 并写入平台键。"""
        matches = sorted(glob.glob(os.path.join(sig_dir, pattern)))
        if not matches:
            print(f'警告：未找到签名文件 {pattern}', file=sys.stderr)
            return
        sig_path = matches[0]
        # 去掉末尾 .sig 得到更新包 asset 名（.sig 与包同目录同名）
        asset_name = os.path.basename(sig_path)[:-4]
        url = url_by_name.get(asset_name)
        if not url:
            print(f'错误：找不到 {asset_name} 的 Release 下载地址', file=sys.stderr)
            sys.exit(1)
        with open(sig_path, encoding='utf-8') as f:
            signature = f.read().strip()
        for key in keys:
            platforms[key] = {'signature': signature, 'url': url}

    add_platform(('darwin-aarch64', 'darwin-aarch64-app'), 'WOCNB_aarch64.app.tar.gz.sig')
    add_platform(('darwin-x86_64', 'darwin-x86_64-app'), 'WOCNB_x64.app.tar.gz.sig')
    add_platform(('windows-x86_64', 'windows-x86_64-nsis'), 'WOCNB_*_x64-setup.exe.sig')
    add_platform(('linux-x86_64', 'linux-x86_64-appimage'), 'WOCNB_*_amd64.AppImage.sig')
    add_platform(('linux-x86_64-deb',), 'WOCNB_*_amd64.deb.sig')

    missing = [k for k in REQUIRED_PLATFORMS if k not in platforms]
    if missing:
        print(f'错误：manifest 缺少必需平台：{missing}', file=sys.stderr)
        sys.exit(1)

    manifest = {
        'version': version,
        'notes': f'WOCNB {version}',
        'pub_date': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'platforms': platforms,
    }
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
        f.write('\n')
    print(f'生成 manifest：{out_path}（{len(platforms)} 个平台键）')


if __name__ == '__main__':
    main()
