"""
[CN] 该文件包含一个 AWS Lambda 处理程序，用于在线进行 Praat 语音分析。
它通过 API Gateway 暴露多个端点，用于创建会话、获取上传URL、触发异步分析以及检索结果。
"""
import json
import os
import uuid
import base64
from typing import Optional, Dict
import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from datetime import datetime, timezone
from decimal import Decimal
import math
import numpy as np
from urllib.parse import urlparse, urlunparse
from refactor_config import load_analysis_branch_config
from structured_logging import create_structured_logger, describe_error, fingerprint_identifier

# ---- Environment and Cache Setup ----
os.environ.setdefault('LOG_LEVEL', 'INFO')
os.environ.setdefault('MPLCONFIGDIR', '/tmp/mplconfig')
os.environ.setdefault('LIBROSA_CACHE_DIR', '/tmp/librosa_cache')
os.environ.setdefault('NUMBA_CACHE_DIR', '/tmp/numba_cache')
os.environ.setdefault('LIBROSA_CACHE_DISABLE', '1')
for d in ('/tmp/mplconfig', '/tmp/librosa_cache', '/tmp/numba_cache'):
    try:
        os.makedirs(d, exist_ok=True)
    except Exception:
        pass

logger = create_structured_logger('online-praat-analysis')

# ---- AWS Clients & Globals ----
_s3_client = None
_dynamodb = None
_lambda_client = None
_table = None
_events_table = None

# ---- Environment Variables ----
DDB_TABLE = os.environ.get('DDB_TABLE')
BUCKET = os.environ.get('BUCKET')
EVENTS_TABLE = os.environ.get('EVENTS_TABLE', 'VoiceFemEvents')
FUNCTION_NAME = os.environ.get('AWS_LAMBDA_FUNCTION_NAME')
AWS_REGION = os.getenv("AWS_REGION", "us-east-1")
US_EAST_1_REGIONAL_ENDPOINT = os.getenv("US_EAST_1_REGIONAL_ENDPOINT", "regional")
USE_LOCALSTACK = os.getenv("USE_LOCALSTACK", "false").strip().lower() in {"1", "true", "yes", "on"}
LOCALSTACK_ENDPOINT = os.getenv("LOCALSTACK_ENDPOINT", "http://localhost:4566")
_branch_cfg = load_analysis_branch_config()
ANALYSIS_PIPELINE = _branch_cfg.pipeline
USE_REFACTOR_V2 = _branch_cfg.use_refactor_v2

def _resolve_service_endpoint(service_name: str) -> Optional[str]:
    """
    [CN] 解析指定 AWS 服务的端点地址，优先级如下：
    1) `AWS_{SERVICE}_ENDPOINT_URL`（如 `AWS_S3_ENDPOINT_URL`）
    2) `AWS_ENDPOINT_URL`
    3) 当 `USE_LOCALSTACK=true` 时使用 `LOCALSTACK_ENDPOINT`
    未命中时返回 None，表示使用 boto3 默认行为。

    :param service_name: 服务名（`s3`/`dynamodb`/`lambda`）。
    :return: 端点 URL 或 None。
    """
    service_key = service_name.strip().upper()
    explicit_service_endpoint = os.getenv(f"AWS_{service_key}_ENDPOINT_URL")
    if explicit_service_endpoint:
        return explicit_service_endpoint

    shared_endpoint = os.getenv("AWS_ENDPOINT_URL")
    if shared_endpoint:
        return shared_endpoint

    if USE_LOCALSTACK:
        return LOCALSTACK_ENDPOINT

    return None

def _is_local_endpoint(endpoint_url: Optional[str]) -> bool:
    """
    [CN] 判断给定端点是否为本地/仿真环境端点。

    :param endpoint_url: 待判断端点。
    :return: True 表示本地端点（localhost/127.0.0.1/localstack）。
    """
    if not endpoint_url:
        return False
    lowered = endpoint_url.lower()
    return ("localhost" in lowered) or ("127.0.0.1" in lowered) or ("localstack" in lowered)

def get_s3_client():
    """
    [CN] 初始化并返回一个单例的 S3 客户端。
    该客户端被配置为使用特定的区域端点和虚拟主机寻址方式，以确保兼容性和性能。
    :return: boto3 S3 客户端实例。
    """
    global _s3_client
    if _s3_client is None:
        endpoint_url = _resolve_service_endpoint("s3")
        is_local_endpoint = _is_local_endpoint(endpoint_url)
        # [CN] 本地 S3 仿真通常要求 path-style 访问；AWS 生产环境保持 virtual-host style。
        s3_config_payload = {
            "addressing_style": "path" if is_local_endpoint else "virtual",
        }
        if not is_local_endpoint:
            s3_config_payload["us_east_1_regional_endpoint"] = US_EAST_1_REGIONAL_ENDPOINT

        # [CN] 若无显式端点配置，则继续使用原有区域端点策略，保证线上行为不变。
        resolved_endpoint_url = endpoint_url or f"https://s3.{AWS_REGION}.amazonaws.com"
        _s3_client = boto3.client(
                         "s3",
                         region_name=AWS_REGION,
                         endpoint_url=resolved_endpoint_url,
                         config=Config(
                             signature_version="s3v4",
                             s3=s3_config_payload,
                         ),
                     )
    return _s3_client

def get_dynamodb():
    """
    [CN] 初始化并返回一个单例的 DynamoDB 资源客户端。
    :return: boto3 DynamoDB 资源实例。
    """
    global _dynamodb
    if _dynamodb is None:
        endpoint_url = _resolve_service_endpoint("dynamodb")
        dynamodb_kwargs = {'region_name': AWS_REGION}
        if endpoint_url:
            dynamodb_kwargs['endpoint_url'] = endpoint_url
        _dynamodb = boto3.resource('dynamodb', **dynamodb_kwargs)
    return _dynamodb

def get_lambda_client():
    """
    [CN] 初始化并返回一个单例的 Lambda 客户端。
    :return: boto3 Lambda 客户端实例。
    """
    global _lambda_client
    if _lambda_client is None:
        endpoint_url = _resolve_service_endpoint("lambda")
        lambda_kwargs = {'region_name': AWS_REGION}
        if endpoint_url:
            lambda_kwargs['endpoint_url'] = endpoint_url
        _lambda_client = boto3.client('lambda', **lambda_kwargs)
    return _lambda_client

def get_table():
    """
    [CN] 使用单例客户端返回一个指向主会话表的 DynamoDB Table 资源。
    :return: DynamoDB Table 资源实例。
    """
    global _table
    if _table is None and DDB_TABLE:
        _table = get_dynamodb().Table(DDB_TABLE)
    return _table

def get_events_table():
    """
    [CN] 使用单例客户端返回一个指向事件表的 DynamoDB Table 资源。
    :return: DynamoDB Table 资源实例。
    """
    global _events_table
    if _events_table is None and EVENTS_TABLE:
        _events_table = get_dynamodb().Table(EVENTS_TABLE)
    return _events_table

CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token',
    'Access-Control-Allow-Methods': 'OPTIONS,POST,GET'
}

# ---------- Serialization Helpers ----------
def _to_dynamo(v):
    """
    [CN] 递归地将一个 Python 对象转换为 DynamoDB 兼容的格式。
    它能处理 numpy 的浮点数/整数、标准的浮点数，有限浮点数转为 Decimal，非有限测量存为 NULL，保留真实零值。
    :param v: 要转换的值或对象。
    :return: DynamoDB 兼容的对象。
    """
    if isinstance(v, (float, np.floating)):
        return Decimal(str(round(float(v), 6))) if math.isfinite(v) else None
    if isinstance(v, np.integer):
        return int(v)
    if isinstance(v, np.ndarray):
        return _to_dynamo(v.tolist())
    if isinstance(v, dict):
        return {k: _to_dynamo(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_to_dynamo(x) for x in v]
    return v

def _from_dynamo(v):
    """
    [CN] 递归地将一个从 DynamoDB 读取的对象（包含 Decimal 类型）转换回标准的 Python 对象。
    :param v: 从 DynamoDB 读取的值或对象。
    :return: 标准的 Python 对象。
    """
    if isinstance(v, Decimal):
        return int(v) if v % 1 == 0 else float(v)
    if isinstance(v, dict):
        return {k: _from_dynamo(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_from_dynamo(x) for x in v]
    return v

# ---------- JWT Helper ----------
def _resolve_display_name_from_claims(claims: Dict[str, Optional[str]]) -> str:
    """
    [CN] 从 JWT claims 中解析用于报告展示的用户名。
    解析优先级遵循产品显示约定：nickname -> name -> username -> cognito:username -> email 前缀。

    :param claims: JWT claims 字典。
    :return: 用户显示名，若无法解析则返回 'N/A'。
    """
    if not claims:
        return 'N/A'

    # [CN] 与 getUserProfile 的解析策略对齐，优先使用昵称。
    display_name = (
        claims.get('nickname')
        or claims.get('name')
        or claims.get('username')
        or claims.get('cognito:username')
    )

    if not display_name:
        email = claims.get('email')
        if isinstance(email, str) and '@' in email:
            display_name = email.split('@', 1)[0]

    return display_name or 'N/A'


def extract_user_info(event) -> Dict[str, Optional[str]]:
    """
    [CN] 从 API Gateway 事件中提取用户ID和用户名。
    该函数首先尝试从 API Gateway 授权方的上下文中获取用户信息，如果失败，则回退到手动解码 Authorization 头中的 JWT token。
    :param event: API Gateway Lambda 事件对象。
    :return: 一个包含 'userId' 和 'userName' 的字典。
    """
    info = {'userId': None, 'userName': 'Anonymous'}

    # [CN] 先尝试 API Gateway 注入的 claims（兼容 HTTP API v2 与 REST API 两种结构）。
    rc = event.get('requestContext', {}) or {}
    authorizer = rc.get('authorizer', {}) or {}
    claims = authorizer.get('jwt', {}).get('claims', {}) or authorizer.get('claims', {}) or {}
    if claims.get('sub'):
        info['userId'] = claims.get('sub')
        info['userName'] = _resolve_display_name_from_claims(claims)
        return info

    # Fallback to manual decoding of Authorization header
    headers = event.get('headers', {}) or {}
    auth_header = headers.get('Authorization') or headers.get('authorization')
    if auth_header and auth_header.lower().startswith('bearer '):
        try:
            token = auth_header.split(' ')[1]
            payload_b64 = token.split('.')[1]
            payload_b64 += '=' * (-len(payload_b64) % 4) # Add padding
            payload = json.loads(base64.urlsafe_b64decode(payload_b64.encode()).decode())

            info['userId'] = payload.get('sub')
            info['userName'] = _resolve_display_name_from_claims(payload)
        except Exception as error:
            logger.warning('identity_decode_failed', describe_error(error))
            # Return default info with no userId
            return {'userId': None, 'userName': 'Anonymous'}

    return info

# ---------- Constants ----------
RAW_PREFIX_TEMPLATE = 'voice-tests/{sessionId}/raw/'
ARTIFACT_PREFIX_TEMPLATE = 'voice-tests/{sessionId}/artifacts/'
REPORT_KEY_TEMPLATE = 'voice-tests/{sessionId}/report.pdf'
MAX_DOWNLOAD_FILES_PER_STEP = 10
TMP_BASE = '/tmp'

# ---------- Analysis Logic ----------
def _sort_and_select_notes(note_paths: list) -> (Optional[str], Optional[str]):
    """
    [CN] 根据文件名按字母顺序对音符文件进行排序，并返回高音和低音文件路径。
    它假设文件名按字母顺序排列时，第一个文件是'high' note，第二个是'low' note。这是基于 S3 键的排序行为。
    :param note_paths: 本地音符文件路径列表。
    :return: 一个包含 (low_note_path, high_note_path) 的元组。
    """
    if not note_paths:
        return None, None

    note_paths.sort(key=os.path.basename)

    # Based on S3's alphabetical sorting, 'high_note.wav' will be first.
    high_note = note_paths[0] if len(note_paths) > 0 else None
    low_note = note_paths[1] if len(note_paths) > 1 else None

    return low_note, high_note

def perform_full_analysis(session_id: str, calibration: dict = None, forms: dict = None, userInfo: dict = None):
    """
    [CN] 执行完整的语音分析流程。
    该函数协调整个分析过程：列出并下载会话的音频文件，调用各种分析模块
    （如 analyze_sustained_vowel, analyze_speech_flow 等），从分析结果生成图表，
    创建最终的 PDF 报告，并将所有产物（图表、PDF）上传到 S3。
    :param session_id: 要分析的会话 ID。
    :param calibration: (可选) 校准数据。
    :param forms: (可选) 用户填写的问卷数据。
    :param userInfo: (可选) 包含用户信息的字典。
    :return: 一个包含 (metrics, charts, report_url) 的元组。
    """
    audio_groups = list_session_audio_keys(session_id)
    logger.info('analysis_audio_groups_loaded', {
        'sessionHash': fingerprint_identifier(session_id),
        'groupCount': len(audio_groups),
        'audioCount': sum(len(files) for files in audio_groups.values()),
    })

    # v2 重构分支（默认开启）。保留 legacy 代码以便回滚。
    if USE_REFACTOR_V2:
        from analysis_refactor_v2 import perform_full_analysis_v2

        logger.info('analysis_pipeline_selected', {'pipeline': ANALYSIS_PIPELINE})
        return perform_full_analysis_v2(
            session_id=session_id,
            audio_groups=audio_groups,
            safe_download=safe_download,
            artifact_prefix=ARTIFACT_PREFIX_TEMPLATE.format(sessionId=session_id),
            bucket=BUCKET,
            s3_client=get_s3_client(),
            forms=forms,
            userInfo=userInfo,
        )

    from analysis import analyze_sustained_vowel, analyze_speech_flow, analyze_glide_files, analyze_note_file_robust, get_lpc_spectrum
    from artifacts import create_time_series_chart, create_vrp_chart, create_pdf_report, create_formant_chart, create_formant_spl_chart, create_placeholder_chart

    metrics = {}
    charts = {}
    debug_info_collection = {}
    artifact_prefix = ARTIFACT_PREFIX_TEMPLATE.format(sessionId=session_id)
    sustained_lpc = None  # 将持续元音的 LPC 光谱留到后面绘图

    # Sustained Vowel (Step 2)
    sustained_keys = audio_groups.get('2', [])[:MAX_DOWNLOAD_FILES_PER_STEP]
    sustained_local = [safe_download(k) for k in sustained_keys if k and k.endswith('.wav')]
    if sustained_local:
        # analyze_sustained_vowel now expects a list and returns a package with metrics, chosen_file, etc.
        sus_metrics_package = analyze_sustained_vowel(sustained_local) or {}
        metrics['sustained'] = sus_metrics_package.get('metrics', {'error': 'analysis_returned_nothing'})

        chosen_sustained_for_charting = sus_metrics_package.get('chosen_file')
        debug_info_collection['sustained'] = sus_metrics_package.get('debug_info')

        # 新增：提取持续元音的 LPC 光谱，作为第 3 条曲线
        sustained_lpc = sus_metrics_package.get('lpc_spectrum')

        # Use the file chosen by the analysis function for the chart
        if chosen_sustained_for_charting:
            buf = create_time_series_chart(chosen_sustained_for_charting)
            if buf:
                ts_key = artifact_prefix + 'timeSeries.png'
                get_s3_client().upload_fileobj(buf, BUCKET, ts_key, ExtraArgs={'ContentType': 'image/png'})
                charts['timeSeries'] = f's3://{BUCKET}/{ts_key}'
    else:
        metrics['sustained'] = {'error': 'no_sustained_audio'}

    # Formant analysis from Step 4
    note_keys = audio_groups.get('4', [])[:MAX_DOWNLOAD_FILES_PER_STEP]
    note_local_paths = [safe_download(k) for k in note_keys if k.endswith('.wav')]
    low_note_file, high_note_file = _sort_and_select_notes(note_local_paths)

    formant_low_metrics, formant_high_metrics = None, None
    spectrum_low, spectrum_high = None, None
    formant_analysis_failed = False

    # The file identified as 'low_note_file' (alphabetically second) is processed first
    if low_note_file:
        logger.info('low_note_analysis_started')
        formant_low_metrics = analyze_note_file_robust(low_note_file)
        debug_info_collection['low_note'] = formant_low_metrics.pop('debug_info', None)
        # Store at the top level of metrics
        metrics['formants_low'] = formant_low_metrics
        if 'error_details' in formant_low_metrics:
            formant_analysis_failed = True
        spectrum_low = get_lpc_spectrum(
            low_note_file,
            analysis_time=formant_low_metrics.get('best_segment_time'),
            is_high_pitch=formant_low_metrics.get('is_high_pitch', False)
        )
        metrics['formants_low']['source_file'] = os.path.basename(low_note_file)

    # The file identified as 'high_note_file' (alphabetically first) is processed second
    if high_note_file:
        logger.info('high_note_analysis_started')
        formant_high_metrics = analyze_note_file_robust(high_note_file)
        debug_info_collection['high_note'] = formant_high_metrics.pop('debug_info', None)
        # Store at the top level of metrics
        metrics['formants_high'] = formant_high_metrics
        if 'error_details' in formant_high_metrics:
            formant_analysis_failed = True
        spectrum_high = get_lpc_spectrum(
            high_note_file,
            analysis_time=formant_high_metrics.get('best_segment_time'),
            is_high_pitch=formant_high_metrics.get('is_high_pitch', True) # Default to True for high note
        )
        metrics['formants_high']['source_file'] = os.path.basename(high_note_file)

    # Create formant charts if data is available, otherwise create placeholders
    if formant_low_metrics and formant_high_metrics and 'error' not in formant_low_metrics and 'error' not in formant_high_metrics:
        formant_buf = create_formant_chart(formant_low_metrics, formant_high_metrics)
        if formant_buf:
            formant_key = artifact_prefix + 'formant.png'
            get_s3_client().upload_fileobj(formant_buf, BUCKET, formant_key, ExtraArgs={'ContentType': 'image/png'})
            charts['formant'] = f's3://{BUCKET}/{formant_key}'
    else:
        formant_analysis_failed = True
        placeholder_buf = create_placeholder_chart('F1-F2 Vowel Space', 'Formant analysis failed.\nSee notes in report for details.')
        if placeholder_buf:
            formant_key = artifact_prefix + 'formant.png'
            get_s3_client().upload_fileobj(placeholder_buf, BUCKET, formant_key, ExtraArgs={'ContentType': 'image/png'})
            charts['formant'] = f's3://{BUCKET}/{formant_key}'

    if spectrum_low or spectrum_high or sustained_lpc:
        formant_spl_buf = create_formant_spl_chart(spectrum_low, spectrum_high, sustained_lpc)
        if formant_spl_buf:
            formant_spl_key = artifact_prefix + 'formant_spl_spectrum.png'
            get_s3_client().upload_fileobj(formant_spl_buf, BUCKET, formant_spl_key, ExtraArgs={'ContentType': 'image/png'})
            charts['formant_spl_spectrum'] = f's3://{BUCKET}/{formant_spl_key}'
    else:
        # 无频谱数据时也必须生成占位图，避免PDF缺失该图表
        reason_msg = 'Formant analysis failed.\nSee notes in report for details.' if formant_analysis_failed else '共振峰分析失败了。可能的原因包括：1. 发声问题：气声过重、声门不稳或发音不清晰，会让共振峰模糊。2. 个体特征：儿童、高音女声或极低音男声的共振峰频率分布特殊，容易超出软件默认参数范围。3.  病理因素：声带小结、麻痹等嗓音疾病，会使信号失真。4. 录音条件差：背景噪音、设备采样率不足、麦克风质量不佳。'
        placeholder_buf = create_placeholder_chart('Formant-SPL Spectrum (LPC)', reason_msg)
        if placeholder_buf:
            formant_spl_key = artifact_prefix + 'formant_spl_spectrum.png'
            get_s3_client().upload_fileobj(placeholder_buf, BUCKET, formant_spl_key, ExtraArgs={'ContentType': 'image/png'})
            charts['formant_spl_spectrum'] = f's3://{BUCKET}/{formant_spl_key}'

    if formant_analysis_failed:
        metrics.setdefault('sustained', {})['formant_analysis_failed'] = True

    # Reading (Step 5)
    reading_keys = audio_groups.get('5', [])[:MAX_DOWNLOAD_FILES_PER_STEP]
    reading_local=[safe_download(k) for k in reading_keys if k.endswith('.wav')]
    chosen_reading=pick_longest_file(reading_local)
    metrics['reading'] = analyze_speech_flow(chosen_reading) if chosen_reading else {'error':'no_reading_audio'}

    # Spontaneous (Step 6)
    spont_keys = audio_groups.get('6', [])[:MAX_DOWNLOAD_FILES_PER_STEP]
    spont_local=[safe_download(k) for k in spont_keys if k.endswith('.wav')]
    chosen_spont=pick_longest_file(spont_local)
    metrics['spontaneous'] = analyze_speech_flow(chosen_spont) if chosen_spont else {'error':'no_spontaneous_audio'}

    # Glide / VRP (Step 3)
    glide_keys = audio_groups.get('3', [])[:MAX_DOWNLOAD_FILES_PER_STEP]
    if glide_keys:
        glide_local=[safe_download(k) for k in glide_keys if k.endswith('.wav')]
        vrp = analyze_glide_files(glide_local)
        metrics['vrp']=vrp
        if isinstance(vrp, dict) and 'error' not in vrp:
            vrp_buf = create_vrp_chart(vrp)
            if vrp_buf:
                vrp_key = artifact_prefix+'vrp.png'
                get_s3_client().upload_fileobj(vrp_buf, BUCKET, vrp_key, ExtraArgs={'ContentType':'image/png'})
                charts['vrp']=f's3://{BUCKET}/{vrp_key}'
    else:
        metrics['vrp']={'error':'no_glide_audio'}

    # Process and add questionnaire scores
    if forms:
        processed_scores = {}
        rbh = forms.get('rbh')
        if rbh and isinstance(rbh, dict):
            processed_scores['RBH'] = {k: v for k, v in rbh.items() if v is not None}

        ovhs9 = forms.get('ovhs9')
        if ovhs9 and isinstance(ovhs9, list):
            # OVHS-9: 9 questions, scale 0-4. Max score 36.
            valid_scores = [s for s in ovhs9 if isinstance(s, int)]
            if len(valid_scores) == 9:
                processed_scores['OVHS-9 Total'] = sum(valid_scores)

        tvqg = forms.get('tvqg')
        if tvqg and isinstance(tvqg, list):
            # TVQ-G: 12 questions, scale 0-4. Max score 48.
            valid_scores = [s for s in tvqg if isinstance(s, int)]
            if len(valid_scores) == 12:
                total = sum(valid_scores)
                processed_scores['TVQ-G Total'] = total
                processed_scores['TVQ-G Percent'] = f"{total * 100 / 48:.0f}%"

        if processed_scores:
            metrics['questionnaires'] = processed_scores

    # PDF Report
    report_key = REPORT_KEY_TEMPLATE.format(sessionId=session_id)
    pdf_buf = create_pdf_report(session_id, metrics, charts, debug_info=debug_info_collection, userInfo=userInfo)
    if pdf_buf:
        get_s3_client().upload_fileobj(pdf_buf, BUCKET, report_key, ExtraArgs={'ContentType': 'application/pdf'})
    report_url = f's3://{BUCKET}/{report_key}'

    return metrics, charts, report_url

# ---------- API Handlers ----------
def handle_create_session(event):
    """
    [CN] API 端点处理程序：创建一个新的分析会话。
    在 DynamoDB 中为经过身份验证的用户创建一个新的会话记录。
    :param event: API Gateway Lambda 事件对象。
    :return: 包含新会话 ID 的 API Gateway 响应。
    """
    userInfo = extract_user_info(event)
    user_id = userInfo.get('userId')
    if not user_id:
        return {'statusCode': 401, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'User not authenticated'})}
    session_id = str(uuid.uuid4())
    try:
        get_table().put_item(Item={
            'sessionId': session_id,
            'userId': user_id,
            'status': 'created',
            'createdAt': int(datetime.utcnow().timestamp())
        })
        return {'statusCode': 201, 'headers': CORS_HEADERS, 'body': json.dumps({'sessionId': session_id})}
    except ClientError as error:
        logger.error('session_create_failed', describe_error(error))
        return {'statusCode': 500, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Could not create session'})}

def handle_get_upload_url(event):
    """
    [CN] API 端点处理程序：为文件上传生成一个预签名的 S3 URL。
    在验证用户对会话的所有权后，为客户端生成一个有时限的 PUT URL。
    :param event: API Gateway Lambda 事件对象，请求体中包含 sessionId, step, fileName。
    :return: 包含预签名上传 URL 的 API Gateway 响应。
    """
    userInfo = extract_user_info(event)
    user_id = userInfo.get('userId')
    if not user_id:
        return {'statusCode': 401, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'User not authenticated'})}

    body = json.loads(event.get('body', '{}'))
    session_id = body.get('sessionId')
    if not all([session_id, body.get('step'), body.get('fileName')]):
        return {'statusCode': 400, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Missing required parameters'})}

    try:
        resp = get_table().get_item(Key={'sessionId': session_id})
        item = resp.get('Item')
        if not item or item.get('userId') != user_id:
            logger.warning('upload_access_denied', {
                'userHash': fingerprint_identifier(user_id),
                'sessionHash': fingerprint_identifier(session_id),
            })
            return {'statusCode': 403, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Forbidden'})}

        object_key = f"voice-tests/{session_id}/raw/{body['step']}/{body['fileName']}"
        url = get_s3_client().generate_presigned_url('put_object', Params={
            'Bucket': BUCKET,
            'Key': object_key
        }, ExpiresIn=3600)
        headers = (event.get('headers') or {})
        normalized_host = str(
            headers.get('x-forwarded-host')
            or headers.get('X-Forwarded-Host')
            or headers.get('host')
            or headers.get('Host')
            or (event.get('requestContext') or {}).get('domainName')
            or ''
        ).lower()
        cdn_host = 'storage.vfs-tracker.cn' if normalized_host.endswith('.cn') else 'storage.vfs-tracker.app'
        try:
            parsed = urlparse(url)
            url = urlunparse((parsed.scheme, cdn_host, parsed.path, parsed.params, parsed.query, parsed.fragment))
        except Exception:
            pass
        return {'statusCode': 200, 'headers': CORS_HEADERS, 'body': json.dumps({'putUrl': url, 'objectKey': object_key})}
    except ClientError as error:
        logger.error('upload_url_failed', describe_error(error))
        return {'statusCode': 500, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Could not generate upload URL'})}

def handle_analyze_trigger(event):
    """
    [CN] API 端点处理程序：触发一个异步分析任务。
    此函数通过使用 'Event' 调用类型再次调用自身来启动分析，从而允许立即返回响应。
    :param event: API Gateway Lambda 事件对象，请求体中包含 sessionId。
    :return: 202 Accepted 响应，表示分析已排队。
    """
    body = json.loads(event.get('body', '{}'))
    session_id = body.get('sessionId')
    if not session_id:
        return {'statusCode': 400, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Missing sessionId'})}

    async_payload = {
        'task': 'analyze',
        'sessionId': session_id,
        'body': body,
        'userInfo': extract_user_info(event)
    }

    try:
        get_table().update_item(
            Key={'sessionId': session_id},
            UpdateExpression='SET #st = :st, updatedAt = :u',
            ExpressionAttributeNames={'#st': 'status'},
            ExpressionAttributeValues={':st': 'processing', ':u': int(datetime.utcnow().timestamp())}
        )

        get_lambda_client().invoke(
            FunctionName=FUNCTION_NAME,
            InvocationType='Event',  # Asynchronous invocation
            Payload=json.dumps(async_payload)
        )

        return {'statusCode': 202, 'headers': CORS_HEADERS, 'body': json.dumps({'status': 'queued', 'sessionId': session_id})}
    except Exception as error:
        logger.error('analysis_queue_failed', {
            'sessionHash': fingerprint_identifier(session_id),
            **describe_error(error),
        })
        return {'statusCode': 500, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Failed to queue analysis'})}

def generate_presigned_url_from_s3_uri(s3_uri: str, event=None, expiration: int = 3600) -> Optional[str]:
    """
    [CN] 解析一个 S3 URI 并为其生成一个有时限的预签名 GET URL。
    还支持将 URL 的主机名重写为 CDN 主机以优化性能。
    :param s3_uri: 要签名的对象的 S3 URI (例如, 's3://bucket/key')。
    :param event: (可选) API Gateway 事件对象，用于 CDN 主机重写。
    :param expiration: URL 的有效时间（秒）。
    :return: 预签名的 URL 字符串，如果失败则返回 None。
    """
    if not s3_uri or not s3_uri.startswith('s3://'):
        return None
    try:
        bucket_name, key = s3_uri[5:].split('/', 1)
        url = get_s3_client().generate_presigned_url(
            'get_object',
            Params={'Bucket': bucket_name, 'Key': key},
            ExpiresIn=expiration
        )
        if event:
            headers = (event.get('headers') if isinstance(event, dict) else {}) or {}
            normalized_host = str(
                headers.get('x-forwarded-host')
                or headers.get('X-Forwarded-Host')
                or headers.get('host')
                or headers.get('Host')
                or (event.get('requestContext') if isinstance(event, dict) else {}).get('domainName')
                or ''
            ).lower()
            cdn_host = 'storage.vfs-tracker.cn' if normalized_host.endswith('.cn') else 'storage.vfs-tracker.app'
            try:
                from urllib.parse import urlparse, urlunparse
                parsed = urlparse(url)
                url = urlunparse((parsed.scheme, cdn_host, parsed.path, parsed.params, parsed.query, parsed.fragment))
            except Exception:
                pass
        return url
    except (ValueError, ClientError) as error:
        logger.error('result_url_failed', describe_error(error))
        return None

def handle_get_results(event):
    """
    [CN] API 端点处理程序：获取指定会话的分析结果。
    在验证用户所有权后，从 DynamoDB 检索会话数据。如果分析完成，它会将产物的 S3 URI 转换为可访问的预签名 URL。
    :param event: API Gateway Lambda 事件对象，路径参数中包含 sessionId。
    :return: 包含会话状态和结果的 API Gateway 响应。
    """
    userInfo = extract_user_info(event)
    user_id = userInfo.get('userId')
    if not user_id:
        return {'statusCode': 401, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'User not authenticated'})}

    session_id = (event.get('pathParameters') or {}).get('sessionId')
    if not session_id:
        return {'statusCode': 400, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Missing sessionId'})}

    try:
        resp = get_table().get_item(Key={'sessionId': session_id})
        item = resp.get('Item')
        if not item or item.get('userId') != user_id:
            logger.warning('results_access_denied', {
                'userHash': fingerprint_identifier(user_id),
                'sessionHash': fingerprint_identifier(session_id),
            })
            return {'statusCode': 404, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Session not found'})}

        # If analysis is done, convert S3 URIs to presigned URLs
        if item.get('status') == 'done':
            if 'charts' in item and isinstance(item['charts'], dict):
                for key, s3_uri in item['charts'].items():
                    item['charts'][key] = generate_presigned_url_from_s3_uri(s3_uri, event) or s3_uri

            # 同一会话的两个已知分析附件使用与报告相同的短时下载链接。
            exports = (item.get('metrics') or {}).get('reproducibility')
            if isinstance(exports, dict):
                prefix = f's3://{BUCKET}/voice-tests/{session_id}/artifacts/'
                for field, filename in (('all_frames_csv', 'ALL.frames.csv'), ('run_config_json', 'run_config.json')):
                    if field in exports:
                        uri = exports[field]
                        exports[field] = generate_presigned_url_from_s3_uri(uri, event) if uri == prefix + filename else None

            if 'reportPdf' in item and isinstance(item['reportPdf'], str):
                item['reportPdf'] = generate_presigned_url_from_s3_uri(item['reportPdf'], event) or item['reportPdf']

        return {'statusCode': 200, 'headers': CORS_HEADERS, 'body': json.dumps(_from_dynamo(item), ensure_ascii=False)}
    except ClientError as error:
        logger.error('results_read_failed', describe_error(error))
        return {'statusCode': 500, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Could not fetch results'})}

# ---------- Async Task Handler ----------
def handle_analyze_task(event):
    """
    [CN] 异步分析任务的处理程序。
    由 `handle_analyze_trigger` 异步调用。它执行 `perform_full_analysis`，
    将结果保存到 DynamoDB，并（如果成功）在事件表中创建一个新的 'self_test' 事件。
    :param event: 包含 'sessionId', 'body', 'userInfo' 的事件负载。
    """
    session_id = event.get('sessionId')
    body = event.get('body', {})
    userInfo = event.get('userInfo', {'userId': None, 'userName': 'N/A'})
    user_id = userInfo.get('userId')
    logger.info('analysis_started', {'sessionHash': fingerprint_identifier(session_id)})

    try:
        metrics, charts, report_url = perform_full_analysis(
            session_id,
            calibration=body.get('calibration'),
            forms=body.get('forms'),
            userInfo=userInfo
        )

        get_table().update_item(
            Key={'sessionId': session_id},
            UpdateExpression='SET #st=:st, #mt=:m, #ch=:c, reportPdf=:r, updatedAt=:u',
            ExpressionAttributeNames={'#st': 'status', '#mt': 'metrics', '#ch': 'charts'},
            ExpressionAttributeValues={
                ':st': 'done',
                ':m': _to_dynamo(metrics),
                ':c': _to_dynamo(charts),
                ':r': report_url,
                ':u': int(datetime.utcnow().timestamp())
            }
        )

        if user_id and get_events_table():
            try:
                event_id = str(uuid.uuid4())
                now_iso = datetime.utcnow().isoformat() + 'Z'

                # 从 S3 URI 中提取对象键
                report_key = report_url.replace(f's3://{BUCKET}/', '') if report_url.startswith('s3://') else report_url

                # 准备 details 对象，严格遵循现有的数据结构，但修正数据源
                spontaneous_metrics = metrics.get('spontaneous', {})
                sustained_metrics = metrics.get('sustained', {})
                vrp_metrics = metrics.get('vrp', {})

                event_details = {
                    'notes': 'VFS Tracker Voice Analysis Tools 自动生成报告',
                    'appUsed': 'VFS Tracker Online Analysis',

                    # 修正：根据用户的精确要求，为顶层指标设置正确的数据源
                    'fundamentalFrequency': spontaneous_metrics.get('f0_mean'), # 来自自发语音
                    'jitter': sustained_metrics.get('jitter_local_percent'),     # 来自持续元音
                    'shimmer': sustained_metrics.get('shimmer_local_percent'),   # 来自持续元音
                    'hnr': sustained_metrics.get('hnr_db'),                      # 来自持续元音
                }

                # 自发语音的算术均值可追溯至新版帧序列；历史结果不追加推测的版本。
                f0 = event_details['fundamentalFrequency']
                if metrics.get('measurement_version') == '2.1' and f0 is not None and math.isfinite(f0) and f0 > 0:
                    event_details['f0Measurement'] = {
                        'task': 'spontaneous',
                        'material': 'free-speech',
                        'algorithmVersion': 'praat-v2.1-filtered-ac',
                        'statistic': 'mean',
                    }

                # 保持顶层 formants 对象的现有结构
                formants_low = metrics.get('formants_low', {})  # 顶层
                if formants_low:
                    event_details['formants'] = {
                        'f1': formants_low.get('F1'),
                        'f2': formants_low.get('F2'),
                        'f3': formants_low.get('F3'),
                    }

                # 保持顶层 pitch 对象的现有结构
                if vrp_metrics and 'error' not in vrp_metrics:
                    event_details['pitch'] = {
                        'max': vrp_metrics.get('f0_max'),
                        'min': vrp_metrics.get('f0_min'),
                    }

                # 保持完整的 full_metrics 对象，以确保向后兼容
                event_details['full_metrics'] = metrics

                get_events_table().put_item(Item={
                    'userId': user_id,
                    'eventId': event_id,
                    'type': 'self_test',
                    'date': now_iso,
                    'details': _to_dynamo(event_details),
                    'status': 'pending',
                    'attachments': [{'fileUrl': report_key, 'fileType': 'application/pdf', 'fileName': 'voice_test_report.pdf'}],
                    'createdAt': now_iso,
                    'updatedAt': now_iso
                })
            except Exception as event_error:
                logger.error('analysis_event_create_failed', {
                    'sessionHash': fingerprint_identifier(session_id),
                    **describe_error(event_error),
                })

    except Exception as error:
        logger.error('analysis_failed', {
            'sessionHash': fingerprint_identifier(session_id),
            **describe_error(error),
        })
        try:
            get_table().update_item(
                Key={'sessionId': session_id},
                UpdateExpression='SET #st=:st, errorMessage=:e, updatedAt=:u',
                ExpressionAttributeNames={'#st': 'status'},
                ExpressionAttributeValues={':st': 'failed', ':e': 'Analysis failed', ':u': int(datetime.utcnow().timestamp())}
            )
        except Exception as status_error:
            logger.error('analysis_failure_status_update_failed', {
                'sessionHash': fingerprint_identifier(session_id),
                **describe_error(status_error),
            })

# ---------- Main Handler & Router ----------
def handler(event, context):
    """
    [CN] Lambda 函数的主入口点和路由器。
    它检查事件是同步 API Gateway 调用还是异步任务。对于 API 调用，它根据 HTTP 方法和路径将请求路由到相应的处理程序。
    :param event: Lambda 事件对象。
    :param context: Lambda 上下文对象。
    :return: API Gateway 响应对象。
    """
    logger.info('request_received', {'requestId': getattr(context, 'aws_request_id', None)})

    if 'task' in event and event['task'] == 'analyze':
        handle_analyze_task(event)
        return {'status': 'ok', 'message': 'Analysis task finished.'}

    if not all([DDB_TABLE, BUCKET, get_table(), FUNCTION_NAME]):
        logger.error('server_configuration_missing')
        return {'statusCode': 500, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Server misconfiguration'})}

    rc = event.get('requestContext', {}) or {}
    http_ctx = rc.get('http', {}) or {}
    method = http_ctx.get('method') or event.get('httpMethod')
    path = (event.get('rawPath') or http_ctx.get('path') or event.get('path', '')).split('?')[0]

    if method == 'OPTIONS':
        return {'statusCode': 204, 'headers': CORS_HEADERS, 'body': ''}
    if method == 'POST' and path.endswith('/sessions'):
        return handle_create_session(event)
    if method == 'POST' and path.endswith('/uploads'):
        return handle_get_upload_url(event)
    if method == 'POST' and path.endswith('/analyze'):
        return handle_analyze_trigger(event)
    if method == 'GET' and '/results/' in path:
        return handle_get_results(event)

    return {'statusCode': 404, 'headers': CORS_HEADERS, 'body': json.dumps({'error': 'Not Found'})}

# Helper functions from original code that are still needed
def list_session_audio_keys(session_id: str):
    """
    [CN] 列出给定会话 ID 在 S3 中的所有音频对象键，并按“步骤”目录分组。
    :param session_id: 要列出文件的会话 ID。
    :return: 一个将步骤 ID 映射到 S3 对象键列表的字典。
    """
    prefix = RAW_PREFIX_TEMPLATE.format(sessionId=session_id)
    paginator = get_s3_client().get_paginator('list_objects_v2')
    groups = {}
    for page in paginator.paginate(Bucket=BUCKET, Prefix=prefix):
        for obj in page.get('Contents', []) or []:
            key = obj['Key']
            parts = key[len(prefix):].split('/')
            if len(parts) < 2:
                continue
            step_id = parts[0]
            groups.setdefault(step_id, []).append(key)
    return groups

def safe_download(key: str) -> str:
    """
    [CN] 安全地将一个文件从 S3 下载到本地临时路径，并处理潜在的错误。
    :param key: 要下载的 S3 对象的键。
    :return: 文件的本地路径，如果下载失败则返回空字符串。
    """
    local_path = os.path.join(TMP_BASE, key.replace('/', '_'))
    try:
        get_s3_client().download_file(BUCKET, key, local_path)
        return local_path
    except Exception as error:
        logger.error('audio_download_failed', describe_error(error))
        return ''

def pick_longest_file(local_paths):
    """
    [CN] 从本地文件路径列表中选择持续时间最长的音频文件。
    :param local_paths: 本地音频文件的路径列表。
    :return: 持续时间最长的文件的路径。
    """
    import wave
    best_path, max_duration = None, -1
    for p in local_paths:
        if not p: continue
        try:
            with wave.open(p, 'rb') as w:
                duration = w.getnframes() / float(w.getframerate())
            if duration > max_duration:
                best_path, max_duration = p, duration
        except Exception as error:
            logger.warning('audio_duration_read_failed', describe_error(error))
    return best_path
