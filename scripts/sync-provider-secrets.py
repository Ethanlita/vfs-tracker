"""将正式部署的三个模型凭据从 GitHub Actions 同步到 AWS Secrets Manager。"""
import json
import os
import re
import subprocess
import sys

ACCOUNT = "296821242554"
REGION = "us-east-1"
PROVIDERS = {
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "gemini": "GEMINI_API_KEY",
}


class AwsError(RuntimeError):
    """只保留 AWS 操作名和公开错误类型，避免将请求正文或凭据写入日志。"""

    def __init__(self, operation, code):
        """记录失败的操作及规范化错误码。"""
        super().__init__(f"{operation}: {code}")
        self.code = code


def aws_command(service, operation, payload):
    """通过 Linux 匿名内存文件传递请求，供 CLI 多次读取，返回解析结果或脱敏错误。"""
    env = {k: v for k, v in os.environ.items() if k not in PROVIDERS.values()}
    # CLI v2 在处理 --cli-input-json 时可能多次打开参数文件；管道第二次读取会得到空数据。
    with os.fdopen(os.memfd_create("vfs-provider-request"), "w+", encoding="utf-8") as request:
        json.dump(payload, request)
        request.seek(0)
        fd = request.fileno()
        cmd = ["aws", "--no-cli-pager", "--region", REGION, "--output", "json", service, operation,
               "--cli-input-json", f"file:///proc/self/fd/{fd}"]
        result = subprocess.run(cmd, stdin=subprocess.DEVNULL, pass_fds=(fd,),
                                capture_output=True, text=True, env=env)
    if result.returncode:
        # CLI 的参数校验错误也可能带有请求正文，因此只显示已知的错误分类。
        match = re.search(r"An error occurred \(([A-Za-z0-9]+)\)", result.stderr)
        safe_codes = {"ResourceNotFoundException", "ResourceExistsException", "AccessDeniedException",
                      "InvalidRequestException", "ThrottlingException", "DecryptionFailure", "EncryptionFailure",
                      "ParamValidation", "ExpiredToken", "InvalidClientTokenId", "SignatureDoesNotMatch"}
        code = match[1] if match and match[1] in safe_codes else "AWSCommandFailed"
        raise AwsError(operation, code)
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise RuntimeError(f"{operation}: invalid AWS response") from None


def current_version(aws, name):
    """获取指定凭据的 AWSCURRENT 版本；仅在资源或该版本不存在时返回 None。"""
    try:
        return aws("secretsmanager", "get-secret-value", {"SecretId": name, "VersionStage": "AWSCURRENT"})
    except AwsError as error:
        if error.code == "ResourceNotFoundException":
            return None
        raise


def synchronize_one(aws, name, value, current):
    """将单个字符串密钥同步到固定名称。值相同时复用版本，发生轮换或回切时返回新版本 ID。"""
    if current is None:
        try:
            return aws("secretsmanager", "create-secret", {"Name": name, "SecretString": value})["VersionId"]
        except AwsError as error:
            if error.code != "ResourceExistsException":
                raise
            # 已有空资源或刚完成并发创建，重复读取可避免多写一版。
            current = current_version(aws, name)
    if current is not None:
        if current.get("SecretString") == value:
            return current["VersionId"]
        if not isinstance(current.get("SecretString"), str):
            raise RuntimeError(f"Expected a string credential for {name}")
    return aws("secretsmanager", "put-secret-value", {"SecretId": name, "SecretString": value})["VersionId"]


def sync_provider_secrets(env, aws=aws_command):
    """先校验所有 Actions 输入、区域、身份并读取三个版本，然后按需写入；返回 Gemini 版本 ID。"""
    if env.get("AWS_REGION") != REGION:
        raise RuntimeError(f"Expected production region {REGION}")
    entries = []
    for provider, variable in PROVIDERS.items():
        value = env.get(variable)
        if not value or re.search(r"\s", value) or len(value.encode()) > 65536:
            raise RuntimeError(f"Missing or malformed Actions credential: {variable}")
        entries.append((provider, "/vfs-tracker/live/providers/" + provider, value))
    if aws("sts", "get-caller-identity", {}).get("Account") != ACCOUNT:
        raise RuntimeError("Unexpected deployment account")

    # 任一读取被拒时不写入。部分写入失败后可以重跑，已同步值不会产生额外版本。
    versions = {name: current_version(aws, name) for _, name, _ in entries}
    for provider, name, value in entries:
        version = synchronize_one(aws, name, value, versions[name])
        if not isinstance(version, str) or not re.fullmatch(r"[A-Za-z0-9-]{32,64}", version):
            raise RuntimeError(f"Invalid version metadata for {name}")
        if provider == "gemini":
            gemini_version = version
    return gemini_version


def main():
    """从当前步骤环境同步，向 GitHub 输出文件仅写入供 SAM 使用的版本 ID。"""
    output = os.environ.get("GITHUB_OUTPUT")
    if not output:
        raise RuntimeError("Missing GitHub step output file")
    version = sync_provider_secrets(os.environ)
    with open(output, "a", encoding="utf-8") as stream:
        stream.write(f"gemini_version={version}\n")
    print("Model provider credential synchronization complete.")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
