"""Offline examples for the scoped CloudFormation import. Uses no AWS credentials."""
import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('recover', Path(__file__).with_name('recover-voice-resources.py'))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
stack_id = 'arn:aws:cloudformation:us-east-1:296821242554:stack/vfs-tracker-test/uuid'
when = '2026-12-02T01:02:03+00:00'
row = dict(StackId=stack_id, LogicalResourceId=mod.TABLE_ID, ResourceType='AWS::DynamoDB::Table',
           PhysicalResourceId=mod.TABLE, Timestamp=when)
events = [dict(row, ResourceStatus='CREATE_IN_PROGRESS', ResourceStatusReason='Resource creation Initiated'),
          dict(row, ResourceStatus='DELETE_SKIPPED')]
original = "Transform: AWS::Serverless-2016-10-31\nResources:\n  Original:\n    Type: AWS::IAM::Role\nOutputs:\n  Keep:\n    Value: !Ref Original\n"


class SimulatedAWS:
    def __init__(self, state='orphan'):
        self.state = state
        self.executed = False
        self.probed = False
        self.created = False

    def call(self, service, action, *args, **kwargs):
        if action == 'get-caller-identity':
            return {'Account': mod.ACCOUNT}
        if action == 'describe-stacks':
            return {'Stacks':[{'StackId':stack_id, 'StackStatus':'UPDATE_ROLLBACK_COMPLETE',
                               'Parameters':[{'ParameterKey':'Env','ParameterValue':'unchanged'}]}]}
        if action == 'list-stack-resources':
            rows = [dict(row,ResourceStatus='IMPORT_COMPLETE')] if self.executed or self.state=='managed' else []
            return {'StackResourceSummaries':rows}
        if action == 'describe-stack-events':
            return {'StackEvents':[] if self.state=='absent' else events}
        if action == 'describe-table':
            self.probed = True
            t = {'TableArn':f'arn:aws:dynamodb:{mod.REGION}:{mod.ACCOUNT}:table/{mod.TABLE}', 'TableStatus':'ACTIVE',
                 'BillingModeSummary':{'BillingMode':'PAY_PER_REQUEST'}, 'KeySchema':[{'AttributeName':'ownerId','KeyType':'HASH'}],
                 'AttributeDefinitions':[{'AttributeName':n,'AttributeType':t} for n,t in [('ownerId','S'),('dueBucket','S'),('nextAt','N')]],
                 'GlobalSecondaryIndexes':[{'IndexName':'DueIndex', 'IndexStatus':'ACTIVE','KeySchema':[
                     {'AttributeName':'dueBucket','KeyType':'HASH'},{'AttributeName':'nextAt','KeyType':'RANGE'}],
                     'Projection':{'ProjectionType':'KEYS_ONLY'}}], 'CreationDateTime':when}
            return {'Table':t}
        if action == 'list-tags-of-resource':
            return {'Tags':[{'Key':'aws:cloudformation:stack-id',
                             'Value':'other' if self.state=='wrong-owner' else stack_id}]}
        if action == 'get-template':
            return {'TemplateBody':original}
        if action == 'create-change-set':
            self.created = True
            import json
            self.template = Path(args[args.index('--template-body')+1].removeprefix('file://')).read_text()
            assert args[args.index('--change-set-type')+1]=='IMPORT'
            assert json.loads(args[args.index('--parameters')+1])==[{'ParameterKey':'Env','UsePreviousValue':True}]
            return {}
        if action == 'describe-change-set':
            return {'Changes':[{'ResourceChange':{'Action':'Modify' if self.state=='wrong-plan' else 'Import',
                'LogicalResourceId':mod.TABLE_ID,'ResourceType':'AWS::DynamoDB::Table','PhysicalResourceId':mod.TABLE}}]}
        if action == 'execute-change-set':
            self.executed = True
            return {}
        if action == 'wait':
            return {}
        raise AssertionError(('unexpected AWS operation',service,action,args))


class RecoveryTests(unittest.TestCase):
    def run_case(self, cloud):
        with patch.object(mod,'aws',side_effect=cloud.call), patch.dict(mod.os.environ,{'STACK_NAME':'vfs-tracker-test','AWS_REGION':mod.REGION}):
            mod.recover()

    def test_orphan_import_preserves_template_and_repeating_skips_managed(self):
        cloud = SimulatedAWS()
        self.run_case(cloud)
        self.assertTrue(cloud.executed)
        self.assertEqual(original, '\n'.join(l for l in cloud.template.split('\n') if not l.startswith('  PracticeRemindersTable:')))
        self.assertIn('"SSEEnabled":false', cloud.template)
        cloud.probed = False
        cloud.created = False
        self.run_case(cloud)
        self.assertFalse(cloud.probed or cloud.created)

    def test_no_creation_evidence_and_already_managed_skip_probes(self):
        for case in ('absent','managed'):
            cloud = SimulatedAWS(case)
            self.run_case(cloud)
            self.assertFalse(cloud.probed or cloud.created or cloud.executed)

    def test_conflicting_ownership_does_not_create_changeset(self):
        cloud = SimulatedAWS('wrong-owner')
        with self.assertRaisesRegex(RuntimeError,'ownership'):
            self.run_case(cloud)
        self.assertFalse(cloud.created or cloud.executed)

    def test_additional_changes_cannot_run(self):
        cloud = SimulatedAWS('wrong-plan')
        with self.assertRaisesRegex(RuntimeError,'Unexpected import plan'):
            self.run_case(cloud)
        self.assertFalse(cloud.executed)

    def test_json_template_preserves_previous_resources(self):
        import json
        old = {'Resources': {'A': {'Type':'AWS::S3::Bucket'}}, 'Outputs':{'Keep':{'Value':'x'}}}
        new = json.loads(mod.augmented_template(json.dumps(old),{'B':{'Type':'AWS::DynamoDB::Table'}}))
        self.assertEqual(new['Outputs'],old['Outputs'])
        self.assertEqual(new['Resources']['A'],old['Resources']['A'])
        self.assertIn('B',new['Resources'])


if __name__ == '__main__':
    unittest.main()
