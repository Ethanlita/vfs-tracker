"""Adopt #192's retained resources into their original stack (no application data access)."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

ACCOUNT = '296821242554'
REGION = 'us-east-1'
TABLE = 'VoiceFemPracticeReminders-live'
BUCKET = f'vfs-tracker-feedback-{ACCOUNT}-{REGION}-live'
TABLE_ID = 'PracticeRemindersTable'
BUCKET_ID = 'AssistantFeedbackBucket'


def require(value, reason):
    """条件为假时抛出带 reason 的 RuntimeError，阻止后续 AWS 操作。"""
    if not value:
        raise RuntimeError(reason)


def aws(*args, missing=()):
    """在固定的生产区域运行给定的 AWS CLI 子命令并解析 JSON。

    无输出时返回空字典。只有调用方明确列入 missing 的错误码才返回 None；
    其他 AWS 错误会中止恢复。读写行为由传入的子命令决定。"""
    cmd = ['aws', '--no-cli-pager', '--region', REGION, '--output', 'json', *args]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode:
        code = re.search(r'An error occurred \(([^)]+)\)', result.stderr)
        code = code.group(1) if code else ''
        if code and code in missing:
            return None
        raise RuntimeError(f'{args[0]} {args[1]} failed: {code or result.stderr[-350:]}')
    return json.loads(result.stdout) if result.stdout.strip() else {}


def timestamp(value):
    """将 CloudFormation 或 DynamoDB 返回的 ISO 8601 时间换算为 Unix 秒。"""
    return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()


def check_provenance(events, stack_id, logical, physical, tags, created=None):
    """从栈事件与资源元数据核实指定物理资源的来源。

    创建和保留事件必须对应同一栈、逻辑 ID 和物理 ID。归属标签冲突时拒绝；
    标签不全时，仅可用给定的创建时间与栈事件相互印证。核实失败抛出 RuntimeError。"""
    rows = [e for e in events if e.get('StackId') == stack_id
            and e.get('LogicalResourceId') == logical and e.get('PhysicalResourceId') == physical]
    created_events = [e for e in rows if e['ResourceStatus'] == 'CREATE_COMPLETE' or
                      (e['ResourceStatus'] == 'CREATE_IN_PROGRESS'
                       and 'creation initiated' in e.get('ResourceStatusReason', '').lower())]
    require(created_events, f'Missing successful creation/initiation evidence for {logical}')
    require(any(e['ResourceStatus'] == 'DELETE_SKIPPED' for e in rows),
            f'No matching retention event for {logical}')
    expected = {'aws:cloudformation:stack-id': stack_id, 'aws:cloudformation:logical-id': logical}
    require(all(tags.get(k, v) == v for k, v in expected.items()), f'Unexpected ownership tags for {logical}')
    has_tags = all(tags.get(k) == v for k, v in expected.items())
    near_creation = created is not None and any(
        abs(timestamp(created) - timestamp(e['Timestamp'])) < 600 for e in created_events)
    require(has_tags or near_creation, f'Cannot verify original owner of {logical}')


def keys(sequence):
    """将 DynamoDB 键定义转换为有序的（属性名，键类型）列表，供精确比对。"""
    return [(x['AttributeName'], x['KeyType']) for x in sequence]


def table_spec():
    """读取并验证提醒表的标识、状态、键、索引和加密配置。

    表不存在时返回 None，通过时返回（导入属性、标签、创建时间）；
    结构或状态异常时中止。只请求表元数据。"""
    lookup = aws('dynamodb', 'describe-table', '--table-name', TABLE,
                 missing=('ResourceNotFoundException',))
    if lookup is None:
        return None
    t = lookup['Table']
    require(t['TableArn'] == f'arn:aws:dynamodb:{REGION}:{ACCOUNT}:table/{TABLE}' and
            t['TableStatus'] == 'ACTIVE', 'Unexpected reminder table identity/status')
    require(t.get('BillingModeSummary', {}).get('BillingMode') == 'PAY_PER_REQUEST'
            and keys(t['KeySchema']) == [('ownerId','HASH')], 'Unexpected reminder table mode/key')
    attrs = {a['AttributeName']: a['AttributeType'] for a in t['AttributeDefinitions']}
    require(attrs == {'ownerId':'S', 'dueBucket':'S', 'nextAt':'N'}, 'Unexpected reminder table attributes')
    gsis = t.get('GlobalSecondaryIndexes', [])
    require(len(gsis) == 1 and gsis[0]['IndexName'] == 'DueIndex' and gsis[0]['IndexStatus'] == 'ACTIVE'
            and keys(gsis[0]['KeySchema']) == [('dueBucket','HASH'),('nextAt','RANGE')]
            and gsis[0]['Projection'] == {'ProjectionType':'KEYS_ONLY'} and not t.get('LocalSecondaryIndexes'),
            'Unexpected reminder table indexes')
    sse = t.get('SSEDescription', {})
    if sse:
        require(sse.get('Status') == 'ENABLED' and sse.get('SSEType') == 'KMS',
                'Unexpected reminder table encryption state')
    # 导入模板先还原表当前的加密方式，后续发布再应用目标配置。
    # Without SSEDescription DynamoDB uses its AWS-owned key. Describe that state for import;
    # the subsequent normal release can then enable the template's AWS-managed key.
    else:
        print('Importing reminder table with its current AWS-owned encryption')
    tags = aws('dynamodb', 'list-tags-of-resource', '--resource-arn', t['TableArn'])['Tags']
    props = {'TableName': {'Fn::Sub': TABLE}, 'BillingMode':'PAY_PER_REQUEST', 'SSESpecification':{'SSEEnabled':bool(sse)},
             'AttributeDefinitions':t['AttributeDefinitions'], 'KeySchema':t['KeySchema'],
             'GlobalSecondaryIndexes': [{key:gsis[0][key] for key in ('IndexName','KeySchema','Projection')}]}
    return props, {x['Key']:x['Value'] for x in tags}, t['CreationDateTime']


def bucket_spec():
    """读取反馈桶的区域、访问控制、加密、生命周期和归属标签。

    桶不存在时返回 None，通过时返回（导入属性、标签、None）；
    配置不匹配时中止。桶没有可用的创建时间，归属检查依赖栈标签。"""
    def get(action, missing=()):
        """对固定反馈桶执行元数据查询，并传入预期的桶所有者账户。"""
        return aws('s3api', action, '--bucket', BUCKET, '--expected-bucket-owner', ACCOUNT, missing=missing)
    location = get('get-bucket-location', ('NoSuchBucket',))
    if location is None:
        return None
    require(location.get('LocationConstraint') in (None, 'us-east-1'), 'Unexpected feedback bucket region')
    block = get('get-public-access-block')['PublicAccessBlockConfiguration']
    require(all(block.get(k) is True for k in ('BlockPublicAcls','IgnorePublicAcls','BlockPublicPolicy',
                                               'RestrictPublicBuckets')), 'Unexpected feedback bucket public access')
    own = get('get-bucket-ownership-controls')['OwnershipControls']['Rules']
    require(own == [{'ObjectOwnership':'BucketOwnerEnforced'}], 'Unexpected feedback bucket ownership')
    enc = get('get-bucket-encryption')['ServerSideEncryptionConfiguration']['Rules']
    require(len(enc) == 1 and enc[0]['ApplyServerSideEncryptionByDefault'] == {'SSEAlgorithm':'AES256'},
            'Unexpected feedback bucket encryption')
    rules = get('get-bucket-lifecycle-configuration')['Rules']
    require(len(rules) == 1, 'Unexpected feedback bucket lifecycle count')
    rule = rules[0]
    prefix = rule.get('Prefix', rule.get('Filter',{}).get('Prefix'))
    require(rule['ID'] == 'ExpireAssistantFeedback' and rule['Status'] == 'Enabled'
            and prefix == 'assistant-feedback/v1/' and rule['Expiration'] == {'Days':90}
            and set(rule) <= {'ID','Status','Filter','Expiration','Prefix'}
            and set(rule.get('Filter',{})) <= {'Prefix'}, 'Unexpected feedback bucket lifecycle')
    rawtags = get('get-bucket-tagging', ('NoSuchTagSet',)) or {}
    props = {'BucketName': {'Fn::Sub':'vfs-tracker-feedback-\u0024{AWS::AccountId}-\u0024{AWS::Region}-live'},
             'PublicAccessBlockConfiguration':block, 'OwnershipControls':{'Rules':own},
             'BucketEncryption':{'ServerSideEncryptionConfiguration':[{'ServerSideEncryptionByDefault':{'SSEAlgorithm':'AES256'}}]},
             'LifecycleConfiguration':{'Rules':[{'Id':rule['ID'], 'Status':rule['Status'],
                                                 'Prefix':prefix, 'ExpirationInDays':90}]}}
    return props, {x['Key']: x['Value'] for x in rawtags.get('TagSet',[])}, None


def augmented_template(original, new):
    """将待导入资源加入原栈模板并返回可交给 CloudFormation 的文本。

    original 可以是 YAML 文本、JSON 文本或解析后的字典。字典输入会直接更新；
    资源名重复或模板结构无法识别时中止，避免覆盖原有定义。"""
    if isinstance(original, str):
        try:
            parsed = json.loads(original)
        except json.JSONDecodeError:
            parsed = None
        if parsed is None:
            # 直接插入资源，保留原 YAML 的内建标签、输出和缩进。
            # Preserve CloudFormation YAML tags and the complete deployed template verbatim.
            matches = list(re.finditer(r'^Resources:[ \t]*(?:#[^\n]*)?\r?$', original, re.MULTILINE))
            require(len(matches) == 1, 'Unexpected deployed YAML structure')
            tail = original[matches[0].end():]
            first_key = re.search(r'^\n(?:[ \t]*#[^\n]*\n|[ \t]*\n)*([ ]+)[\w"\'-]+:', tail)
            require(first_key, 'Cannot identify top-level YAML resource indent')
            indent = first_key.group(1)
            for k in new:
                require(not re.search(r'^' + indent + re.escape(k) + r'\s*:', original, re.MULTILINE),
                        'Resource already present in original YAML')
            addition = ''.join('\n'+indent+k+': '+json.dumps(v,separators=(',',':')) for k,v in new.items())
            pos = matches[0].end()
            return original[:pos] + addition + original[pos:]
        original = parsed
    require(isinstance(original,dict) and isinstance(original.get('Resources'),dict), 'Invalid deployed template')
    require(not (original['Resources'].keys() & new.keys()), 'Resource already present in deployed JSON')
    original['Resources'].update(new)
    return json.dumps(original, separators=(',',':'))


def recover():
    """从 STACK_NAME 读取原栈，核对 AWS_REGION、账户与现有资源后执行导入。

    已由该栈管理或无需接管的资源会跳过。需要导入时，创建变更集，核对其只含
    预期的 Import，执行后等待完成并验证归属。超过内联限制的模板先写入 SAM
    产物桶。校验或 AWS 调用失败时抛出异常。"""
    name = os.environ['STACK_NAME']
    require(os.environ.get('AWS_REGION') == REGION and
            aws('sts','get-caller-identity')['Account'] == ACCOUNT, 'Unexpected deployment account/region')
    stack = aws('cloudformation','describe-stacks','--stack-name',name)['Stacks'][0]
    stack_id = stack['StackId']
    require(stack_id.startswith(f'arn:aws:cloudformation:{REGION}:{ACCOUNT}:stack/vfs-tracker') and
            stack['StackStatus'] in ('UPDATE_ROLLBACK_COMPLETE','IMPORT_COMPLETE','UPDATE_COMPLETE','CREATE_COMPLETE'),
            'Unexpected deployment stack or state')
    current = aws('cloudformation','list-stack-resources','--stack-name',stack_id)['StackResourceSummaries']
    events = aws('cloudformation','describe-stack-events','--stack-name',stack_id)['StackEvents']
    resources, specs = {}, []
    for logical, physical, typ, ident, probe in [
        (TABLE_ID,TABLE,'AWS::DynamoDB::Table','TableName',table_spec),
        (BUCKET_ID,BUCKET,'AWS::S3::Bucket','BucketName',bucket_spec),
    ]:
        managed = [r for r in current if r['LogicalResourceId']==logical and
                   r['ResourceStatus'] in ('CREATE_COMPLETE','UPDATE_COMPLETE','IMPORT_COMPLETE')]
        if managed:
            require(all(r['PhysicalResourceId']==physical and r['ResourceType']==typ for r in managed),
                    f'Unexpected currently managed identity: {logical}')
            print(logical + ' already managed')
            continue
        # 对创建桶被拒的历史，仅检查拒绝时间之后属于该栈的新创建证据。
        # A denied CreateBucket can have an earlier 'creation initiated' event without creating a bucket.
        # Skip that attempt; any later attempt with a verified physical ID is evaluated independently.
        denied = [timestamp(e['Timestamp']) for e in events if logical == BUCKET_ID
                  and e.get('StackId') == stack_id and e.get('LogicalResourceId') == logical
                  and e.get('ResourceStatus') == 'CREATE_FAILED'
                  and 's3:createbucket' in e.get('ResourceStatusReason', '').lower()
                  and any(word in e.get('ResourceStatusReason', '').lower() for word in
                          ('not authorized', 'access denied', 'accessdenied', '403'))]
        retained = any((not denied or timestamp(e['Timestamp']) > max(denied)) and e.get('StackId') == stack_id and e.get('LogicalResourceId') == logical and
                       e.get('PhysicalResourceId') == physical and e.get('ResourceType') == typ and
                       (e['ResourceStatus'] == 'CREATE_COMPLETE' or
                        (e['ResourceStatus'] == 'CREATE_IN_PROGRESS' and
                         'creation initiated' in e.get('ResourceStatusReason', '').lower())) for e in events)
        if not retained:
            print(logical + ' has no creation evidence for this stack; skipping import')
            continue
        result = probe()
        if result is None:
            print(logical + ' does not exist; normal deployment can create it')
            continue
        props, tags, created = result
        check_provenance(events, stack_id, logical, physical, tags, created)
        resources[logical] = {'Type':typ,'DeletionPolicy':'Retain','UpdateReplacePolicy':'Retain','Properties':props}
        specs.append({'ResourceType':typ,'LogicalResourceId':logical,'ResourceIdentifier':{ident:physical}})
    if not specs:
        return
    original = aws('cloudformation','get-template','--stack-name',stack_id,'--template-stage','Original')['TemplateBody']
    template = augmented_template(original, resources)
    params = [{'ParameterKey':p['ParameterKey'],'UsePreviousValue':True} for p in stack.get('Parameters',[])]
    with tempfile.TemporaryDirectory() as work:
        path = Path(work)/'import.yaml'
        path.write_text(template, encoding='utf-8')
        body = ['--template-body','file://'+str(path)]
        if path.stat().st_size > 51200:
            buckets = aws('cloudformation','list-stack-resources','--stack-name','aws-sam-cli-managed-default')['StackResourceSummaries']
            dest = [r['PhysicalResourceId'] for r in buckets if r['ResourceType']=='AWS::S3::Bucket'
                    and r['PhysicalResourceId'].startswith('aws-sam-cli-managed-default-samclisourcebucket-')]
            require(len(dest)==1, 'Cannot identify SAM artifact bucket')
            key = 'vfs-retained-import/'+hashlib.sha256(path.read_bytes()).hexdigest()+'.yaml'
            aws('s3api','put-object','--expected-bucket-owner',ACCOUNT,'--bucket',dest[0],'--key',key,'--body',str(path))
            body = ['--template-url',f'https://s3.{REGION}.amazonaws.com/{dest[0]}/{key}']
        change = 'voice-resource-import-'+dt.datetime.now(dt.timezone.utc).strftime('%Y%m%d%H%M%S%f')
        flags = ['--parameters',json.dumps(params)] if params else []
        aws('cloudformation','create-change-set','--stack-name',stack_id,'--change-set-name',change,
            '--change-set-type','IMPORT','--resources-to-import', json.dumps(specs),
            '--capabilities','CAPABILITY_NAMED_IAM','CAPABILITY_AUTO_EXPAND', *body,*flags)
        locate = ['--stack-name',stack_id,'--change-set-name',change]
        aws('cloudformation','wait','change-set-create-complete',*locate)
        plan = aws('cloudformation','describe-change-set',*locate)
        changes = [c.get('ResourceChange',{}) for c in plan.get('Changes',[])]
        require(len(changes)==len(specs) and all(c.get('Action')=='Import' for c in changes)
                and all(c.get('PhysicalResourceId') in (None, '',
                        TABLE if c.get('LogicalResourceId')==TABLE_ID else BUCKET) for c in changes)
                and {(c.get('LogicalResourceId'),c.get('ResourceType')) for c in changes} ==
                    {(i['LogicalResourceId'],i['ResourceType']) for i in specs}, 'Unexpected import plan; stopped')
        print('Confirmed import only: '+', '.join(sorted(resources)), flush=True)
        aws('cloudformation','execute-change-set',*locate)
        aws('cloudformation','wait','stack-import-complete','--stack-name',stack_id)
        linked = aws('cloudformation','list-stack-resources','--stack-name',stack_id)['StackResourceSummaries']
        for spec in specs:
            require(any(r['LogicalResourceId']==spec['LogicalResourceId'] and
                        r.get('PhysicalResourceId')==next(iter(spec['ResourceIdentifier'].values())) and
                        r['ResourceStatus']=='IMPORT_COMPLETE' for r in linked), 'Post-import resource check failed')
    print('Retained resources reattached')


if __name__ == '__main__':
    recover()
