#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""WOCNB · CNB updater manifest 完整性聚合（原子发布的判定核心）

背景（2026-12-07 用户反馈）：
  tag_push 会同时触发 release-macos / release-windows 两条流水线，旧逻辑中
  两边各自把「自己平台的条目」合并进固定 tag updater-manifest 的 latest.json。
  先完成的一方先把 manifest.version 推进到新版本，但 platforms 只有自己平台：
  缺平台的客户端 check() 看到新版本后按自己的 target 找签名会抛 TargetNotFound。

本模块把「版本推进」变为一次原子操作：
  1. 轮询当前版本 Release 的资产，等 darwin-aarch64 / windows-x86_64 的
     更新包与 .sig 全部到位（这是唯一允许推进 version 的条件）；
  2. 只有 release-macos / release-windows 的 upload 阶段都已终态，且连续
     N 次确认资产仍缺，才判定本次有平台降级并跳过发布（保持现网旧清单）；
  3. 资产齐全后直接从 Release 资产生成完整 manifest，字段与平台键保持
     与旧版完全一致，老客户端零改动即可继续工作。

退出码：0=清单已生成；2=资产不齐/平台降级，调用方应保持现网旧清单；1=真实错误。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

# 平台键 → (更新包资产名模板, 签名资产名模板)
# 新增热更新平台时必须同步这里（与客户端 tauri.conf.json 的 target 键一一对应）。
PLATFORM_ASSET_TEMPLATES: Dict[str, Tuple[str, str]] = {
    "darwin-aarch64": (
        "wocnb-{version}-macos-arm64.app.tar.gz",
        "wocnb-{version}-macos-arm64.app.tar.gz.sig",
    ),
    "windows-x86_64": (
        "wocnb-{version}-windows-x64-setup.exe",
        "wocnb-{version}-windows-x64-setup.exe.sig",
    ),
}

# release-macos / release-windows 两条流水线缺一不可；只由 macOS 线调用本脚本。
REQUIRED_PIPELINES = ("release-macos", "release-windows")
TERMINAL_OK = {"success"}
TERMINAL_BAD = {"error", "fail", "failure", "cancel", "canceled", "skipped"}

MAX_ATTEMPTS = 60          # 60 * 15s = 15 分钟，覆盖 Windows 线完整构建
INTERVAL_SEC = 15
GRACE_CHECKS = 3           # upload 终态后再确认 3 次，容忍资产列表落库延迟
MAX_API_FAILURES = 5       # Release API 连续失败到这个次数视为真实故障


def utc_timestamp() -> str:
    """返回 updater 清单要求的 UTC RFC 3339 时间串。"""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def expected_assets(version: str) -> Dict[str, Tuple[str, str]]:
    """按版本号展开各平台期望的 (更新包名, 签名名)。"""
    return {
        platform: (pkg.format(version=version), sig.format(version=version))
        for platform, (pkg, sig) in PLATFORM_ASSET_TEMPLATES.items()
    }


def missing_assets(assets: Dict[str, Any], expected: Dict[str, Tuple[str, str]]) -> List[str]:
    """列出尚未出现在 Release 中的资产名（包与签名分开检查）。"""
    missing: List[str] = []
    for pkg, sig in expected.values():
        if pkg not in assets:
            missing.append(pkg)
        if sig not in assets:
            missing.append(sig)
    return missing


def uploads_settled(status_payload: Dict[str, Any], build_id: str) -> Tuple[bool, str]:
    """判断两条发布流水线的 upload 阶段是否都已到终态。

    这里刻意保守：流水线尚未同时出现、upload 阶段尚未上报、状态值不认识时
    都返回“未终态”，宁可多等一会，也不能误判为平台降级而提前跳过。
    """
    if not build_id:
        return False, "缺少 CNB_BUILD_ID，无法判定流水线终态"
    body = (status_payload or {}).get("data") or status_payload or {}
    pipelines = body.get("pipelinesStatus") or {}

    found: Dict[str, Dict[str, Any]] = {}
    for pipeline in pipelines.values():
        name = pipeline.get("name") if isinstance(pipeline, dict) else None
        if name in REQUIRED_PIPELINES:
            found[name] = pipeline
    if len(found) != len(REQUIRED_PIPELINES):
        return False, "构建状态中尚未同时出现 release-macos / release-windows"

    details: List[str] = []
    for name in REQUIRED_PIPELINES:
        pipeline = found[name]
        pipeline_status = str(pipeline.get("status") or "").lower()
        stages = pipeline.get("stages") or []
        upload = next((s for s in stages if isinstance(s, dict) and s.get("name") == "upload"), None)
        if upload is None:
            # 流水线已整体终态（成功/失败/取消）却没有 upload 明细：
            # 可能是 upload 前失败，也可能是状态接口不返回阶段明细；两种情况
            # 都不会再有资产，可判定已终态。流水线仍在跑则继续等。
            if pipeline_status in TERMINAL_OK.union(TERMINAL_BAD):
                details.append(f"{name}: 流水线 {pipeline_status}（无 upload 阶段明细）")
                continue
            return False, f"{name}: upload 阶段尚未上报（流水线 {pipeline_status or 'unknown'}）"
        stage_status = str(upload.get("status") or "").lower()
        if stage_status not in TERMINAL_OK.union(TERMINAL_BAD):
            return False, f"{name}: upload={stage_status or 'unknown'}"
        details.append(f"{name}: upload={stage_status}")
    return True, "; ".join(details)


def make_get_json(token: str) -> Callable[[str, int], Dict[str, Any]]:
    """构造 JSON GET 函数；token 为空时不带 Authorization（用于公开清单回读）。"""
    headers = {"Accept": "application/vnd.cnb.api+json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    def get_json(url: str, timeout: int = 30) -> Dict[str, Any]:
        request = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.load(response)
    return get_json


def make_get_text() -> Callable[[str, int], str]:
    """构造签名文件下载函数：.sig 原文就是 base64 文本，不能二次解码。"""
    def get_text(url: str, timeout: int = 60) -> str:
        request = urllib.request.Request(url, headers={"Accept": "*/*"})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.read().decode("utf-8").strip()
    return get_text


def asset_url(asset: Dict[str, Any], slug: str, tag: str) -> str:
    """优先用 API 返回的公开下载地址，缺失时按 CNB 固定规则拼装。"""
    public_url = asset.get("browser_download_url")
    if public_url:
        return public_url
    return f"https://cnb.cool/{slug}/-/releases/download/{tag}/{asset['name']}"


def poll_and_build(
    version: str,
    api: str,
    slug: str,
    build_id: str,
    tag: str,
    *,
    get_json: Callable[[str, int], Dict[str, Any]],
    get_text: Callable[[str, int], str],
    sleep: Callable[[int], None] = time.sleep,
    max_attempts: int = MAX_ATTEMPTS,
    interval_sec: int = INTERVAL_SEC,
    grace_checks: int = GRACE_CHECKS,
    now_fn: Callable[[], str] = utc_timestamp,
) -> Optional[Dict[str, Any]]:
    """等待全平台资产齐全并生成清单；返回 None 表示应跳过本次发布。"""
    expected = expected_assets(version)
    release_url = f"{api}/{slug}/-/releases/tags/{tag}"
    status_url = f"{api}/{slug}/-/build/status/{build_id}" if build_id else ""

    api_failures = 0
    settle_hits = 0
    assets: Dict[str, Any] = {}
    for attempt in range(1, max_attempts + 1):
        try:
            release = get_json(release_url, 30)
            api_failures = 0
        except Exception as err:
            api_failures += 1
            print(f"[manifest] Release 查询失败（连续 {api_failures}/{MAX_API_FAILURES} 次）：{err}", flush=True)
            if api_failures >= MAX_API_FAILURES:
                raise RuntimeError("Release API 连续失败，终止发布（不会动现网清单）") from err
            sleep(interval_sec)
            continue

        assets = {
            item["name"]: item
            for item in (release.get("assets") or [])
            if isinstance(item, dict) and item.get("name")
        }
        missing = missing_assets(assets, expected)
        if not missing:
            print(f"[manifest] 全平台更新包与签名已齐全（第 {attempt} 次查询）", flush=True)
            break

        if status_url:
            try:
                settled, detail = uploads_settled(get_json(status_url, 30), build_id)
            except Exception as err:
                settled, detail = False, f"构建状态查询失败：{err}"
        else:
            settled, detail = False, "未提供 CNB_BUILD_ID"

        if settled:
            # upload 已终态仍缺资产时不要立刻放弃：API 落库可能有秒级延迟。
            settle_hits += 1
            if settle_hits >= grace_checks:
                print(
                    f"[manifest] 跳过发布：{detail}；仍缺 {', '.join(missing)}。"
                    "判定本次有平台降级/构建失败，保持现网旧清单，"
                    "避免缺平台客户端出现 TargetNotFound。",
                    flush=True,
                )
                return None
            print(
                f"[manifest] upload 已终态但资产未出现（{detail}），"
                f"第 {settle_hits}/{grace_checks} 次确认，等待资产落库…",
                flush=True,
            )
        else:
            settle_hits = 0
            print(
                f"[manifest] 第 {attempt}/{max_attempts} 次：仍缺 {', '.join(missing)}"
                f"（{detail}），等待中…",
                flush=True,
            )
        sleep(interval_sec)
    else:
        print(
            "[manifest] 等待超时，资产仍未齐全；跳过发布（保持现网旧版本）",
            flush=True,
        )
        return None

    # 资产齐全后从 Release 资产聚合，不依赖任何流水线本地产物。
    manifest: Dict[str, Any] = {
        "version": version,
        "notes": f"WOCNB v{version}",
        "pub_date": now_fn(),
        "platforms": {},
    }
    for platform, (pkg, sig) in expected.items():
        signature = get_text(asset_url(assets[sig], slug, tag), 60)
        if not signature:
            raise RuntimeError(f"签名文件为空：{sig}")
        manifest["platforms"][platform] = {
            "signature": signature,
            "url": asset_url(assets[pkg], slug, tag),
        }
        print(f"[manifest]   {platform} → {pkg}", flush=True)
    return manifest


def verify_manifest(
    manifest: Dict[str, Any],
    version: str,
    platforms: Optional[Tuple[str, ...]] = None,
) -> List[str]:
    """回读自校验：version 与所有必需平台条目都必须存在且非空。"""
    errors: List[str] = []
    if not isinstance(manifest, dict):
        return ["清单不是 JSON 对象"]
    if manifest.get("version") != version:
        errors.append(f"version={manifest.get('version')} != {version}")
    entries = manifest.get("platforms") or {}
    if not isinstance(entries, dict):
        return ["platforms 不是 JSON 对象"]
    for key in platforms or tuple(PLATFORM_ASSET_TEMPLATES):
        entry = entries.get(key)
        if not isinstance(entry, dict) or not entry.get("signature") or not entry.get("url"):
            errors.append(f"缺 {key} 的完整条目（signature/url）")
    return errors


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="CNB updater manifest 完整性聚合")
    parser.add_argument("--version", default=os.environ.get("APP_VERSION", ""), help="目标版本号")
    parser.add_argument("--api", default=os.environ.get("CNB_API_ENDPOINT", "https://api.cnb.cool"))
    parser.add_argument("--slug", default=os.environ.get("CNB_REPO_SLUG_LOWERCASE") or os.environ.get("CNB_REPO_SLUG", ""))
    parser.add_argument("--build-id", default=os.environ.get("CNB_BUILD_ID", ""))
    parser.add_argument("--out", default="manifest-out/latest.json")
    parser.add_argument("--verify-url", default="", help="只回读校验该 URL 的现网清单")
    parser.add_argument("--max-attempts", type=int, default=int(os.environ.get("MANIFEST_MAX_ATTEMPTS", MAX_ATTEMPTS)))
    parser.add_argument("--interval", type=int, default=int(os.environ.get("MANIFEST_INTERVAL_SEC", INTERVAL_SEC)))
    parser.add_argument("--grace-checks", type=int, default=int(os.environ.get("MANIFEST_GRACE_CHECKS", GRACE_CHECKS)))
    args = parser.parse_args(argv)

    if not args.version:
        parser.error("缺少 --version / APP_VERSION")
    # 回读的是公开下载 URL（会 302 到 asset.cnb.cool），不能把 CNB
    # Authorization 头带到另一个域，否则部分 CDN 会拒绝 → 误报自校验失败。
    if args.verify_url:
        try:
            remote = make_get_json("")(args.verify_url, 60)
        except Exception as err:
            print(f"[manifest] 自校验失败：清单回读失败：{err}", file=sys.stderr, flush=True)
            return 1
        errors = verify_manifest(remote, args.version)
        if errors:
            print(f"[manifest] 自校验失败：{'；'.join(errors)}", file=sys.stderr, flush=True)
            return 1
        keys = ", ".join(sorted((remote.get("platforms") or {}).keys()))
        print(f"[manifest] 自校验通过：version={args.version}，平台键={keys}", flush=True)
        return 0

    if not args.slug:
        parser.error("缺少 --slug / CNB_REPO_SLUG_LOWERCASE")
    token = os.environ.get("CNB_TOKEN", "")
    if not token:
        parser.error("缺少 CNB_TOKEN")
    get_json = make_get_json(token)
    get_text = make_get_text()
    slug = args.slug.lower()
    try:
        manifest = poll_and_build(
            args.version,
            args.api,
            slug,
            args.build_id,
            f"v{args.version}",
            get_json=get_json,
            get_text=get_text,
            max_attempts=args.max_attempts,
            interval_sec=args.interval,
            grace_checks=args.grace_checks,
        )
    except Exception as err:
        print(f"[manifest] 生成清单失败：{err}", file=sys.stderr, flush=True)
        return 1
    if manifest is None:
        return 2

    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(manifest, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    print(
        f"[manifest] 已生成完整清单：{args.out}（{', '.join(sorted(manifest['platforms']))}）",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
