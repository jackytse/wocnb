#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""CNB updater manifest 原子发布的竞态分支单测。

运行：python3 -m unittest discover -s scripts/ci -p 'test_*.py' -v
不依赖网络：HTTP 与 sleep 全部通过构造函数注入。
"""
import io
import os
import sys
import unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_cnb_updater_manifest as manifest  # noqa: E402


def asset(name):
    """构造一条形似 CNB Release API 的资产记录。"""
    return {"name": name, "browser_download_url": f"https://download.test/{name}"}


def upload_status(pipeline_names=("release-macos", "release-windows"), stage_status="success"):
    """构造构建状态：pipelinesStatus 以 pipelineId 为 key，按 name 匹配。"""
    pipelines = {}
    for index, name in enumerate(pipeline_names):
        pipelines[f"p-{index}"] = {
            "name": name,
            "status": "running",
            "stages": [{"name": "upload", "status": stage_status}],
        }
    return {"data": {"pipelinesStatus": pipelines}}


class FakeHttp:
    """按 URL 分流的假 HTTP 客户端，记录签名下载次数与地址。"""

    def __init__(self, assets_sequence, status=None):
        self.assets_sequence = list(assets_sequence)
        self.status = status or {}
        self.release_calls = 0
        self.signatures_read = []

    def get_json(self, url, timeout=30):
        if "/releases/tags/" in url:
            index = min(self.release_calls, len(self.assets_sequence) - 1)
            self.release_calls += 1
            return {"assets": [asset(name) for name in self.assets_sequence[index]]}
        if "/build/status/" in url:
            return self.status
        raise AssertionError(f"意外的 JSON 请求：{url}")

    def get_text(self, url, timeout=60):
        self.signatures_read.append(url)
        return "ED_TEST_SIGNATURE_BASE64"


class UpdaterManifestTest(unittest.TestCase):
    version = "0.1.0-rc.67"
    mac_pkg = f"wocnb-{version}-macos-arm64.app.tar.gz"
    mac_sig = mac_pkg + ".sig"
    win_pkg = f"wocnb-{version}-windows-x64-setup.exe"
    win_sig = win_pkg + ".sig"

    def setUp(self):
        self.sleeps = []

    def fake_sleep(self, seconds):
        self.sleeps.append(seconds)

    def run_publish(self, http, *, build_id="", max_attempts=3, grace_checks=2):
        output = io.StringIO()
        with redirect_stdout(output):
            result = manifest.poll_and_build(
                self.version,
                "https://api.test",
                "jackytse/wocnb",
                build_id,
                f"v{self.version}",
                get_json=http.get_json,
                get_text=http.get_text,
                sleep=self.fake_sleep,
                max_attempts=max_attempts,
                interval_sec=0,
                grace_checks=grace_checks,
                now_fn=lambda: "2026-12-07T00:00:00Z",
            )
        return result, output.getvalue()

    def test_waits_for_both_platforms_then_builds_complete_manifest(self):
        # 第一次只有 macOS 资产（模拟 Windows 仍在构建），第二次才齐全。
        http = FakeHttp([[self.mac_pkg, self.mac_sig],
                         [self.mac_pkg, self.mac_sig, self.win_pkg, self.win_sig]])
        result, log = self.run_publish(http)

        self.assertIsNotNone(result)
        self.assertEqual(result["version"], self.version)
        self.assertEqual(result["notes"], f"WOCNB v{self.version}")
        self.assertEqual(result["pub_date"], "2026-12-07T00:00:00Z")
        self.assertEqual(set(result["platforms"]), {"darwin-aarch64", "windows-x86_64"})
        self.assertEqual(result["platforms"]["windows-x86_64"]["signature"], "ED_TEST_SIGNATURE_BASE64")
        self.assertTrue(result["platforms"]["darwin-aarch64"]["url"].endswith(self.mac_pkg))
        self.assertEqual(len(http.signatures_read), 2)
        self.assertEqual(self.sleeps, [0])

    def test_skips_after_upload_terminal_but_assets_missing(self):
        # upload 都成功但 Release 里没有 Windows 资产：必须跳过，不能推进版本。
        http = FakeHttp([[self.mac_pkg, self.mac_sig]], status=upload_status())
        result, log = self.run_publish(http, build_id="sn-test", max_attempts=6, grace_checks=2)

        self.assertIsNone(result)
        # grace_checks=2：第一次确认后等待，第二次确认即放弃，不再多等一轮
        self.assertEqual(len(self.sleeps), 1)
        self.assertIn("判定本次有平台降级", log)
        self.assertEqual(http.signatures_read, [])

    def test_does_not_skip_before_both_pipelines_visible(self):
        # 构建状态刚上报时只有 macOS 线：不能被误判为「另一平台降级」。
        http = FakeHttp([[self.mac_pkg, self.mac_sig]],
                        status=upload_status(pipeline_names=("release-macos",)))
        result, log = self.run_publish(http, build_id="sn-test", max_attempts=2, grace_checks=1)

        self.assertIsNone(result)
        self.assertIn("等待超时", log)
        self.assertNotIn("判定本次有平台降级", log)
        self.assertEqual(len(self.sleeps), 2)

    def test_terminal_pipeline_without_stage_details_still_settles(self):
        # 状态接口不返回 stages 时，按流水线整体终态判定，避免白等 15 分钟。
        status = {"pipelinesStatus": {
            "p-0": {"name": "release-macos", "status": "success"},
            "p-1": {"name": "release-windows", "status": "error"},
        }}
        http = FakeHttp([[self.mac_pkg, self.mac_sig]], status=status)
        result, log = self.run_publish(http, build_id="sn-test", max_attempts=4, grace_checks=2)

        self.assertIsNone(result)
        self.assertIn("判定本次有平台降级", log)
        self.assertIn("无 upload 阶段明细", log)

    def test_upload_stage_still_running_keeps_waiting(self):
        http = FakeHttp([[self.mac_pkg, self.mac_sig]],
                        status=upload_status(stage_status="running"))
        result, log = self.run_publish(http, build_id="sn-test", max_attempts=3, grace_checks=1)

        self.assertIsNone(result)
        self.assertIn("upload=running", log)
        self.assertNotIn("判定本次有平台降级", log)

    def test_verify_manifest_rejects_partial_platforms(self):
        partial = {
            "version": self.version,
            "platforms": {"darwin-aarch64": {"signature": "ED", "url": "https://x"}},
        }
        errors = manifest.verify_manifest(partial, self.version)
        self.assertEqual(len(errors), 1)
        self.assertIn("windows-x86_64", errors[0])

        complete = dict(partial, platforms=dict(
            partial["platforms"],
            **{"windows-x86_64": {"signature": "ED", "url": "https://y"}},
        ))
        self.assertEqual(manifest.verify_manifest(complete, self.version), [])


if __name__ == "__main__":
    unittest.main()
