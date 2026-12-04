"""让 SAM 离线核对本地 Web Function 的模板，真实源码仍由下一步 sam build 打包。"""
from pathlib import Path
import subprocess
import tempfile

production = Path(__file__).resolve().parents[1] / 'infra/template-production.yaml'
source = production.read_text(encoding='utf-8')
# SAM CLI 1.174.1 在普通函数上会模拟 S3 CodeUri，在 Web Function 上遗漏了这步。
# 仅为本地 validate 使用示例 S3 路径。部署同构建始终读取原模板和真实资源标识符。
local_code = 'CodeUri: ../lambda-functions/gemini-proxy/ # attachment Web Function archive'
if source.count(local_code) != 1:
    raise ValueError('Missing local attachment archive in production template')
with tempfile.NamedTemporaryFile(mode='w', suffix='.yaml', dir=production.parent) as temp:
    temp.write(source.replace(local_code, 'CodeUri: s3://sam-validation-bucket/attachment-code.zip'))
    temp.flush()
    subprocess.run(['sam', 'validate', '--template', temp.name], check=True)
