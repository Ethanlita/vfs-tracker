"""离线验证部署用模型凭据同步，不访问 AWS 或真实密钥。"""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import shutil
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

spec = importlib.util.spec_from_file_location("provider_sync", Path(__file__).with_name("sync-provider-secrets.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

ENV = dict(AWS_REGION=mod.REGION, ANTHROPIC_API_KEY="test-anthropic",
           OPENAI_API_KEY="test-openai", GEMINI_API_KEY="test-gemini")
PREFIX = "/vfs-tracker/live/providers/"


class MemoryAws:
    """只支持发布使用的 STS 和 Secrets Manager 操作，按供应商保存测试版本。"""

    def __init__(self, account=mod.ACCOUNT):
        """建立内存凭据存储和调用记录。"""
        self.account = account
        self.versions = {}
        self.calls = []

    def __call__(self, service, operation, payload):
        """模拟 AWS 响应与并发创建所用的错误码。"""
        self.calls.append(operation)
        if (service, operation) == ("sts", "get-caller-identity"):
            return {"Account": self.account}
        name = payload.get("Name") or payload.get("SecretId")
        if service != "secretsmanager" or name not in {PREFIX + p for p in mod.PROVIDERS}:
            raise AssertionError("Unexpected AWS service or resource")
        rows = self.versions.get(name, [])
        if operation == "get-secret-value":
            if payload.get("VersionStage") != "AWSCURRENT":
                raise AssertionError("Expected AWSCURRENT")
            if not rows:
                raise mod.AwsError(operation, "ResourceNotFoundException")
            return rows[-1]
        if operation == "create-secret" and name in self.versions:
            raise mod.AwsError(operation, "ResourceExistsException")
        if operation not in ("create-secret", "put-secret-value"):
            raise AssertionError("Unexpected AWS operation")
        current = dict(VersionId=str(uuid4()), SecretString=payload["SecretString"])
        self.versions.setdefault(name, []).append(current)
        return {"VersionId": current["VersionId"]}


class ProviderSyncTests(unittest.TestCase):
    def test_rotation_is_idempotent_and_can_restore_a_previous_value(self):
        """轮换后重新启用旧值时仍应成为 AWSCURRENT，仅变更的供应商新增版本。"""
        aws = MemoryAws()
        initial = mod.sync_provider_secrets(ENV, aws)
        self.assertEqual(mod.sync_provider_secrets(ENV, aws), initial)
        self.assertEqual(mod.sync_provider_secrets(dict(ENV, OPENAI_API_KEY="other"), aws), initial)
        rotated = mod.sync_provider_secrets(dict(ENV, GEMINI_API_KEY="rotated"), aws)
        restored = mod.sync_provider_secrets(ENV, aws)
        self.assertEqual(len({initial, rotated, restored}), 3)
        self.assertEqual(len(aws.versions[PREFIX + "anthropic"]), 1)
        self.assertEqual(len(aws.versions[PREFIX + "openai"]), 3)
        self.assertEqual([r["SecretString"] for r in aws.versions[PREFIX + "gemini"]],
                         ["test-gemini", "rotated", "test-gemini"])

    def test_missing_key_wrong_region_or_wrong_account(self):
        """缺少任一凭据、区域或身份不匹配时均不得写入。"""
        aws = MemoryAws()
        mod.sync_provider_secrets(ENV, aws)
        aws.calls.clear()
        for key in mod.PROVIDERS.values():
            with self.assertRaisesRegex(RuntimeError, key):
                mod.sync_provider_secrets(dict(ENV, **{key: " "}), aws)
        with self.assertRaisesRegex(RuntimeError, "region"):
            mod.sync_provider_secrets(dict(ENV, AWS_REGION="us-west-2"), aws)
        self.assertFalse(aws.calls)
        aws.account = "000000000000"
        with self.assertRaisesRegex(RuntimeError, "account"):
            mod.sync_provider_secrets(ENV, aws)
        self.assertEqual(aws.calls, ["get-caller-identity"])
        self.assertTrue(all(len(rows) == 1 for rows in aws.versions.values()))

    def test_access_denied_and_retry_after_interrupted_write(self):
        """读取失败不写，部分写入后再次运行只补齐余项。"""
        aws = MemoryAws()

        def deny_read(service, op, data):
            if op == "get-secret-value" and data["SecretId"].endswith("gemini"):
                raise mod.AwsError(op, "AccessDeniedException")
            return aws(service, op, data)

        def interrupt(service, op, data):
            if op == "create-secret" and data["Name"].endswith("openai"):
                raise mod.AwsError(op, "ThrottlingException")
            return aws(service, op, data)

        with self.assertRaisesRegex(RuntimeError, "AccessDenied"):
            mod.sync_provider_secrets(ENV, deny_read)
        self.assertFalse(aws.versions)
        with self.assertRaisesRegex(RuntimeError, "Throttling"):
            mod.sync_provider_secrets(ENV, interrupt)
        self.assertEqual(len(aws.versions), 1)
        mod.sync_provider_secrets(ENV, aws)
        self.assertEqual([len(rows) for rows in aws.versions.values()], [1, 1, 1])

    def test_existing_empty_and_concurrent_create(self):
        """已有空资源可初始化，同时创建相同值会复用已有版本。"""
        aws = MemoryAws()
        aws.versions[PREFIX + "anthropic"] = []

        def race(service, op, data):
            if op == "create-secret" and data["Name"].endswith("gemini"):
                aws(service, op, data)
            return aws(service, op, data)

        version = mod.sync_provider_secrets(ENV, race)
        self.assertEqual(len(aws.versions[PREFIX + "gemini"]), 1)
        self.assertEqual(aws.versions[PREFIX + "gemini"][0]["VersionId"], version)
        self.assertEqual(len(aws.versions[PREFIX + "anthropic"]), 1)

    @unittest.skipUnless(hasattr(os, "memfd_create"), "需要 Linux 的匿名内存文件")
    def test_cli_error_does_not_include_secret(self):
        """验证进程参数和子进程环境均不含密钥；错误只包含允许公开的类型。"""
        payload = {"Name": PREFIX + "gemini", "SecretString": ENV["GEMINI_API_KEY"]}

        def reject(args, **kwargs):
            fd, = kwargs["pass_fds"]
            self.assertIn(f"file:///proc/self/fd/{fd}", args)
            self.assertNotIn(payload["SecretString"], " ".join(args))
            self.assertFalse(set(mod.PROVIDERS.values()) & kwargs["env"].keys())
            with open(f"/proc/self/fd/{fd}", encoding="utf-8") as stream:
                self.assertEqual(json.load(stream), payload)
            return subprocess.CompletedProcess(args, 1, "", "An error occurred (AccessDeniedException): " + payload["SecretString"])

        with patch.dict(os.environ, ENV), patch.object(mod.subprocess, "run", side_effect=reject):
            with self.assertRaisesRegex(mod.AwsError, "^create-secret: AccessDeniedException$"):
                mod.aws_command("secretsmanager", "create-secret", payload)

    @unittest.skipUnless(hasattr(os, "memfd_create") and shutil.which("aws"), "需要 Linux runner 和实际 AWS CLI")
    def test_real_cli_reads_the_entire_request_at_a_loopback_endpoint(self):
        """用实际 CLI 解析无参数和带凭据的请求；用本机端点接收，账户和密钥均为合成值。"""
        received = []

        class Endpoint(BaseHTTPRequestHandler):
            """实现测试需要的两个 AWS 协议响应，所有请求仅到达回环地址。"""

            def do_POST(self):
                """返回 STS 的 XML 或 Secrets Manager 的 JSON，并保留测试请求体。"""
                body = self.rfile.read(int(self.headers["Content-Length"]))
                target = self.headers.get("X-Amz-Target")
                received.append((target, body))
                self.send_response(200)
                if target:
                    self.send_header("Content-Type", "application/x-amz-json-1.1")
                    response = json.dumps({"VersionId": "11111111-1111-4111-8111-111111111111",
                                           **({"SecretString": "synthetic-provider-key"} if target.endswith(".GetSecretValue") else {})}).encode()
                else:
                    self.send_header("Content-Type", "text/xml")
                    response = (b'<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">'
                                b'<GetCallerIdentityResult><Account>000000000000</Account></GetCallerIdentityResult>'
                                b'</GetCallerIdentityResponse>')
                self.end_headers()
                self.wfile.write(response)

        with tempfile.TemporaryDirectory() as directory, HTTPServer(("127.0.0.1", 0), Endpoint) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            clean = {"PATH": os.environ["PATH"], "HOME": directory, "AWS_EC2_METADATA_DISABLED": "true",
                     "AWS_ACCESS_KEY_ID": "fixture", "AWS_SECRET_ACCESS_KEY": "fixture",
                     "AWS_MAX_ATTEMPTS": "1", "AWS_ENDPOINT_URL": f"http://127.0.0.1:{server.server_port}"}
            payload = {"Name": PREFIX + "gemini", "SecretString": "synthetic-provider-key"}
            try:
                with patch.dict(os.environ, clean, clear=True):
                    identity = mod.aws_command("sts", "get-caller-identity", {})
                    created = mod.aws_command("secretsmanager", "create-secret", payload)
                    current = mod.current_version(mod.aws_command, payload["Name"])
                    changed = {"SecretId": payload["Name"], "SecretString": "synthetic-rotated-key"}
                    updated = mod.aws_command("secretsmanager", "put-secret-value", changed)
            finally:
                server.shutdown()
                thread.join()
        self.assertEqual(identity["Account"], "000000000000")
        self.assertEqual(created["VersionId"], updated["VersionId"])
        self.assertEqual(current["SecretString"], payload["SecretString"])
        self.assertEqual([target for target, _ in received[1:]],
                         ["secretsmanager.CreateSecret", "secretsmanager.GetSecretValue", "secretsmanager.PutSecretValue"])
        for (_, body), expected in zip(received[1:], (
            payload, {"SecretId": payload["Name"], "VersionStage": "AWSCURRENT"}, changed
        )):
            decoded = json.loads(body)
            # CLI 可以自行附加 ClientRequestToken；检查应用交给 CLI 的全部字段。
            self.assertEqual({key: decoded[key] for key in expected}, expected)


if __name__ == "__main__":
    unittest.main()
