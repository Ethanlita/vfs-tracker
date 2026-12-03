"""使用与生产 SAM CLI 1.174.1 相同的转换器验证反馈接口的两层授权。"""

import unittest
from pathlib import Path

from samtranslator.parser.parser import Parser
from samtranslator.translator.translator import Translator
from samtranslator.yaml_helper import yaml_parse


class FeedbackApiIntegrationTest(unittest.TestCase):
    """验证生产模板生成的网关方法及 Lambda 调用许可。"""

    def test_gateway_checks_admin_and_invokes_lambda_with_resource_permission(self):
        """管理员身份通过签名验证，网关用路由专属的资源策略调用 Lambda。"""
        production = yaml_parse(Path("infra/template-production.yaml").read_text(encoding="utf-8"))
        resources = production["Resources"]
        function = resources["GeminiProxyFunction"]["Properties"]

        # 保留真实 API、认证配置和事件，仅将本地函数包换成无需上传的测试源码。
        template = {
            "Transform": production["Transform"],
            "Parameters": production["Parameters"],
            "Globals": {"Api": production["Globals"]["Api"]},
            "Resources": {
                "VoiceFemApi": resources["VoiceFemApi"],
                "GeminiProxyFunction": {
                    "Type": "AWS::Serverless::Function",
                    "Properties": {
                        "InlineCode": "exports.handler = async () => ({});",
                        "Handler": function["Handler"],
                        "Runtime": function["Runtime"],
                        "Role": "arn:aws:iam::123456789012:role/FeedbackRuntime",
                        "Events": {"AdminFeedback": function["Events"]["AdminFeedback"]},
                    },
                },
            },
        }

        result = Translator({}, Parser()).translate(template, {})["Resources"]
        route = result["VoiceFemApi"]["Properties"]["Body"]["paths"]["/admin/assistant-feedback"]
        method = route["post"]
        self.assertIn({"AWS_IAM": []}, method["security"])
        integration = method["x-amazon-apigateway-integration"]
        self.assertEqual(integration["type"], "aws_proxy")
        self.assertNotIn("credentials", integration)

        permissions = [
            resource["Properties"] for resource in result.values()
            if resource["Type"] == "AWS::Lambda::Permission"
        ]
        self.assertEqual(len(permissions), 1)
        permission = permissions[0]
        self.assertEqual(permission["Principal"], "apigateway.amazonaws.com")
        self.assertEqual(permission["Action"], "lambda:InvokeFunction")
        self.assertEqual(permission["FunctionName"], {"Ref": "GeminiProxyFunction"})
        arn, refs = permission["SourceArn"]["Fn::Sub"]
        self.assertTrue(arn.endswith("/POST/admin/assistant-feedback"), arn)
        self.assertIn({"Ref": "VoiceFemApi"}, refs.values())


if __name__ == "__main__":
    unittest.main()
