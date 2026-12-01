from io import BytesIO
import matplotlib.pyplot as plt
from matplotlib.ticker import ScalarFormatter
import numpy as np
import librosa
import parselmouth
from reportlab.pdfgen import canvas
from reportlab.lib.pagesizes import letter
from reportlab.lib.units import inch
from datetime import datetime, timezone
import json
import boto3
from reportlab.lib.utils import ImageReader
# 新增：更优排版支持
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Image as RLImage, Table, TableStyle, PageBreak, KeepTogether
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.enums import TA_CENTER, TA_LEFT
from reportlab.lib import colors
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
import os
import matplotlib.font_manager as fm
from structured_logging import create_structured_logger, describe_error, fingerprint_identifier

# Table row background colors (subtle pastels)
LIGHT_PINK = colors.HexColor("#fdf2f8")
LIGHT_GRAY = colors.HexColor("#f9fafb")

logger = create_structured_logger('online-praat-analysis.artifacts')

def _resolve_artifacts_s3_endpoint() -> str | None:
    """Resolve optional S3 endpoint for artifacts module.

    [CN] 优先级：`AWS_S3_ENDPOINT_URL` > `AWS_ENDPOINT_URL` > (`USE_LOCALSTACK` 时 `LOCALSTACK_ENDPOINT`)。
    返回 None 时，使用 boto3 默认 S3 端点。
    """
    explicit_s3_endpoint = os.getenv('AWS_S3_ENDPOINT_URL')
    if explicit_s3_endpoint:
        return explicit_s3_endpoint

    shared_endpoint = os.getenv('AWS_ENDPOINT_URL')
    if shared_endpoint:
        return shared_endpoint

    use_localstack = os.getenv('USE_LOCALSTACK', 'false').strip().lower() in {'1', 'true', 'yes', 'on'}
    if use_localstack:
        return os.getenv('LOCALSTACK_ENDPOINT', 'http://localhost:4566')

    return None

# --- Font Configuration ---
_CJK_FONT_NAME = 'NotoSansSC'
_EN_FONT_NAME = 'Roboto'
_FALLBACK_FONT_NAME = 'Helvetica'
_CJK_FONT_REGISTERED = False
_EN_FONT_REGISTERED = False

# 假设字体文件与此脚本位于同一目录或Lambda层中
# 在部署时，确保 'NotoSansSC-Regular.ttf' 文件存在
font_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'NotoSansSC-Regular.ttf')
en_font_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'Roboto-Regular.ttf')

if not os.path.exists(font_path):
    # 如果在当前目录找不到，尝试在根目录或通用字体目录查找
    # 这是为了适应不同的Lambda部署结构
    possible_paths = [
        '/var/task/NotoSansSC-Regular.ttf',
        os.path.join(os.path.dirname(__file__), 'NotoSansSC-Regular.ttf')
    ]
    for p in possible_paths:
        if os.path.exists(p):
            font_path = p
            break

try:
    if os.path.exists(font_path):
        # 为 ReportLab 注册中文字体
        pdfmetrics.registerFont(TTFont(_CJK_FONT_NAME, font_path))
        # 为 Matplotlib 注册中文字体
        fm.fontManager.addfont(font_path)
        _CJK_FONT_REGISTERED = True
        _FONT = _CJK_FONT_NAME
        logger.info('cjk_font_registered')
    else:
        _FONT = _FALLBACK_FONT_NAME
        logger.warning('cjk_font_missing')

    # 注册英文 Roboto 字体以改善字距
    if os.path.exists(en_font_path):
        pdfmetrics.registerFont(TTFont(_EN_FONT_NAME, en_font_path))
        fm.fontManager.addfont(en_font_path)
        _EN_FONT_REGISTERED = True
        logger.info('english_font_registered')
    else:
        logger.warning('english_font_missing')

    # Matplotlib 全局字体配置: 先英文 Roboto 再中文 NotoSansSC
    plt.rcParams['font.family'] = 'sans-serif'
    plt.rcParams['font.sans-serif'] = [_EN_FONT_NAME, _CJK_FONT_NAME, 'sans-serif']
    plt.rcParams['axes.unicode_minus'] = False  # 正确显示负号

except Exception as error:
    _FONT = _FALLBACK_FONT_NAME
    logger.error('font_registration_failed', describe_error(error))

# 统一的 Matplotlib 字体属性（若可用）


def _bilingual(text: str) -> str:
    """Return HTML-styled bilingual text using Roboto for English and
    the configured CJK font for Chinese. If no separator is found, the
    whole text is treated as English.  The function expects strings
    formatted like "English / 中文"."""
    english_font = _EN_FONT_NAME if _EN_FONT_REGISTERED else _FALLBACK_FONT_NAME
    parts = text.split('/', 1)
    if len(parts) == 2:
        en, zh = parts[0].strip(), parts[1].strip()
        return (
            f'<font name="{english_font}">{en}</font> / '
            f'<font name="{_FONT}">{zh}</font>'
        )
    return f'<font name="{english_font}">{text}</font>'


def create_placeholder_chart(title: str, message: str):
    """Creates a placeholder chart with a title and a message.
    明确指定字体，避免中文不显示。
    """
    logger.debug('placeholder_chart_create_started')
    try:
        fig, ax = plt.subplots(figsize=(10, 6))
        # 标题与主体文字使用 rcParams 字体 (Roboto + NotoSansSC)
        ax.set_title(title)
        ax.text(
            0.5,
            0.5,
            message,
            ha='center',
            va='center',
            fontsize=12,
            color='gray',
            wrap=True,
        )
        ax.set_xticks([])
        ax.set_yticks([])
        for sp in ('top','right','bottom','left'):
            ax.spines[sp].set_visible(False)
        fig.tight_layout()
        buf = BytesIO()
        plt.savefig(buf, format='png')
        buf.seek(0)
        plt.close(fig)
        return buf
    except Exception as error:
        logger.error('placeholder_chart_create_failed', describe_error(error))
        return None


def create_time_series_chart(file_path, f0min=75, f0max=600, *, frames=None):
    """
    Creates a time series chart with waveform and F0 contour.

    Args:
        file_path (str): The local path to the .wav file.
        frames: 已筛选的统一声学帧。新版图表直接读取摘要所用的帧与时间。
        f0min (int): Minimum pitch frequency.
        f0max (int): Maximum pitch frequency.

    Returns:
        BytesIO: A BytesIO object containing the PNG image of the chart.
                 Returns None if chart generation fails.
    """
    logger.debug('time_series_chart_create_started')
    try:
        # Load audio data
        y, sr = librosa.load(file_path, sr=None)
        if frames is None:
            pitch = parselmouth.Sound(file_path).to_pitch(pitch_floor=f0min, pitch_ceiling=f0max)
            pitch_time = pitch.xs()
            pitch_values = np.asarray(pitch.selected_array['frequency'], dtype=float).copy()
        else:
            pitch_time = np.asarray([r['time_s'] for r in frames], dtype=float)
            pitch_values = np.asarray([r['f0_hz'] for r in frames], dtype=float)
        pitch_values[pitch_values <= 0] = np.nan
        
        # Create plot
        fig, ax1 = plt.subplots(figsize=(10, 4))
        
        # Plot waveform
        time = np.arange(len(y)) / sr
        ax1.plot(time, y, color='#8e44ad', alpha=0.6, label='Waveform')
        ax1.set_xlabel("Time (s)")
        ax1.set_ylabel("Amplitude", color='#8e44ad')
        ax1.tick_params(axis='y', labelcolor='#8e44ad')
        # 根据实际波形动态调整纵轴，避免误导性的衰减外观
        peak = np.max(np.abs(y)) or 1
        ax1.set_ylim([-peak, peak])
        ax1.grid(True, linestyle='--', alpha=0.6)

        # Plot F0 on a second y-axis
        ax2 = ax1.twinx()
        ax2.plot(pitch_time, pitch_values, color='#e74c3c', linewidth=2, label='Fundamental Frequency (F0)')
        ax2.set_ylabel("Frequency (Hz)", color='#e74c3c')
        ax2.tick_params(axis='y', labelcolor='#e74c3c')
        ax2.yaxis.set_major_formatter(ScalarFormatter()) # Disable scientific notation
        if frames is None or not np.any(np.isfinite(pitch_values)):
            ax2.set_ylim([f0min, f0max])

        plt.title("Waveform and F0 Time Series")
        fig.tight_layout()
        
        # Save to a BytesIO object
        buf = BytesIO()
        plt.savefig(buf, format='png')
        buf.seek(0)
        plt.close(fig)
        
        logger.debug('time_series_chart_created')
        return buf

    except Exception as error:
        logger.error('time_series_chart_create_failed', describe_error(error))
        return create_placeholder_chart('Time Series Waveform & F0', 'Chart generation failed.')


def create_vrp_chart(data):
    """创建真实(基础版) VRP 图。
    参数 data 需包含键: bins(list[{f0_center_hz,spl_min,spl_max,spl_mean}])。
    若数据不足则返回占位图。
    """
    logger.debug('vrp_chart_create_started')
    try:
        bins = data.get('bins') if isinstance(data, dict) else None
        if not bins:
            raise ValueError('No bins for VRP')
        freqs = [b['f0_center_hz'] for b in bins]
        spl_min = [b['spl_min'] for b in bins]
        spl_max = [b['spl_max'] for b in bins]
        spl_mean = [b['spl_mean'] for b in bins]
        fig, ax = plt.subplots(figsize=(8,5))
        ax.fill_between(freqs, spl_min, spl_max, color='#c9e6ff', alpha=0.6, label='Range (min-max)')
        ax.plot(freqs, spl_mean, color='#0077cc', linewidth=2, label='Mean SPL')
        # 使用线性坐标并显示具体数值刻度
        ax.set_xlim(min(freqs), max(freqs))
        ax.xaxis.set_major_formatter(ScalarFormatter())
        # 增加横轴刻度密度，便于读取不同频率点
        ax.set_xticks(np.linspace(min(freqs), max(freqs), num=10))
        ax.set_xlabel('Frequency (Hz)')
        ax.set_ylabel('SPL dB(A) (est)')
        ax.set_title('Voice Range Profile')
        ax.grid(True, linestyle='--', alpha=0.4)
        ax.legend()
        buf = BytesIO()
        plt.tight_layout()
        plt.savefig(buf, format='png')
        buf.seek(0)
        plt.close(fig)
        return buf
    except Exception as error:
        logger.error('vrp_chart_create_failed', describe_error(error))
        return create_placeholder_chart('Voice Range Profile', 'VRP Data Unavailable')


def create_formant_chart(formant_low, formant_high, *, loudness_anchors=False):
    """绘制 F1/F2。loudness_anchors 区分轻响元音与旧协议的高低音高。"""
    logger.debug('formant_chart_create_started')
    try:
        fig, ax = plt.subplots(figsize=(8, 6))

        low_label, high_label = ('Soft vowel', 'Loud vowel') if loudness_anchors else ('Lowest Note', 'Highest Note')
        # Plot points only if data is valid
        if formant_low and formant_low.get('F1') and formant_low.get('F2'):
            ax.plot(formant_low['F2'], formant_low['F1'], 'o', markersize=10, color='blue', label=low_label)
            ax.text(formant_low['F2'] + 20, formant_low['F1'], low_label)

        if formant_high and formant_high.get('F1') and formant_high.get('F2'):
            ax.plot(formant_high['F2'], formant_high['F1'], 'o', markersize=10, color='red', label=high_label)
            ax.text(formant_high['F2'] + 20, formant_high['F1'], high_label)

        # Standard F1-F2 chart conventions
        ax.set_xlabel('F2 (Hz)')
        ax.set_ylabel('F1 (Hz)')
        ax.set_title('F1-F2 Vowel Space')
        ax.xaxis.set_major_formatter(ScalarFormatter()) # Disable scientific notation
        ax.yaxis.set_major_formatter(ScalarFormatter()) # Disable scientific notation
        ax.invert_xaxis()
        ax.invert_yaxis()
        ax.grid(True, linestyle='--', alpha=0.6)
        ax.legend()

        buf = BytesIO()
        plt.tight_layout()
        plt.savefig(buf, format='png')
        buf.seek(0)
        plt.close(fig)
        return buf
    except Exception as error:
        logger.error('formant_chart_create_failed', describe_error(error))
        return create_placeholder_chart('F1-F2 Vowel Space', 'Formant data incomplete.')


def create_formant_spl_chart(spectrum_low, spectrum_high, spectrum_sustained=None):
    """Creates a Formant-SPL (LPC Spectrum) chart."""
    logger.debug('formant_spl_chart_create_started')
    try:
        fig, ax = plt.subplots(figsize=(10, 6))

        # Plot spectrum for the lowest note
        if spectrum_low and 'frequencies' in spectrum_low and 'spl_values' in spectrum_low:
            ax.plot(spectrum_low['frequencies'], spectrum_low['spl_values'], color='blue', label='Lowest Note Spectrum')

        # Plot spectrum for the highest note
        if spectrum_high and 'frequencies' in spectrum_high and 'spl_values' in spectrum_high:
            ax.plot(spectrum_high['frequencies'], spectrum_high['spl_values'], color='red', label='Highest Note Spectrum')

        # Plot spectrum for the sustained vowel
        if spectrum_sustained and 'frequencies' in spectrum_sustained and 'spl_values' in spectrum_sustained:
            ax.plot(spectrum_sustained['frequencies'], spectrum_sustained['spl_values'], color='green', linestyle='--', label='Sustained Vowel Spectrum')

        ax.set_xlabel('Frequency (Hz)')
        ax.set_ylabel('SPL (dB)')
        ax.set_title('Formant-SPL Spectrum (LPC)')
        ax.set_xlim(0, 5500)
        # 增加更多刻度，便于用户读取共振峰位置
        ax.set_xticks(np.arange(0, 5501, 500))
        ax.xaxis.set_major_formatter(ScalarFormatter())
        # y 轴刻度以 10 dB 为间隔
        ymin, ymax = ax.get_ylim()
        ax.set_yticks(np.arange(int(ymin // 10 * 10), int(ymax // 10 * 10 + 20), 10))
        ax.grid(True, linestyle='--', alpha=0.6)
        ax.legend()

        buf = BytesIO()
        plt.tight_layout()
        plt.savefig(buf, format='png')
        buf.seek(0)
        plt.close(fig)
        return buf
    except Exception as error:
        logger.error('formant_spl_chart_create_failed', describe_error(error))
        return create_placeholder_chart('Formant-SPL Spectrum (LPC)', 'Spectrum data unavailable.')


def create_diagnostic_charts(debug_info: dict, title: str):
    """Creates a multi-panel chart with diagnostic data from the analysis."""
    frames = []
    if isinstance(debug_info, dict):
        frames = debug_info.get('frames') or debug_info.get('best_window_frames') or []
    if not frames:
        return create_placeholder_chart(f"Diagnostics: {title}", "No frame data available for diagnostics.")


    try:
        times = [f['time'] for f in frames]
        fig, axes = plt.subplots(5, 1, figsize=(10, 15), sharex=True)
        fig.suptitle(f"Analysis Diagnostics: {title}", fontsize=16)

        # 1. F0 and HNR Plot
        axes[0].plot(times, [f.get('f0') for f in frames], 'o-', label='F0 (Hz)', markersize=2, color='blue')
        ax0_twin = axes[0].twinx()
        ax0_twin.plot(times, [f.get('hnr') for f in frames], 'o-', label='HNR (dB)', markersize=2, color='green')
        axes[0].set_ylabel('F0 (Hz)', color='blue')
        ax0_twin.set_ylabel('HNR (dB)', color='green')
        axes[0].legend(loc='upper left')
        ax0_twin.legend(loc='upper right')
        axes[0].grid(True, linestyle='--')

        # 2. Formant Frequencies
        axes[1].plot(times, [f.get('f1') for f in frames], 'o', label='F1', markersize=2, color='#3498db')
        axes[1].plot(times, [f.get('f2') for f in frames], 'o', label='F2', markersize=2, color='#e74c3c')
        axes[1].plot(times, [f.get('f3') for f in frames], 'o', label='F3', markersize=2, color='#2ecc71')
        axes[1].set_ylabel('Formant Freq (Hz)')
        axes[1].legend()
        axes[1].grid(True, linestyle='--')

        # 3. Formant Bandwidths
        axes[2].plot(times, [f.get('b1') for f in frames], 'o', label='B1', markersize=2, color='#3498db')
        axes[2].plot(times, [f.get('b2') for f in frames], 'o', label='B2', markersize=2, color='#e74c3c')
        axes[2].set_ylabel('Formant BW (Hz)')
        axes[2].legend()
        axes[2].grid(True, linestyle='--')

        # 4. Confidence Scores (F1)
        axes[3].plot(times, [f.get('c1_p_score') for f in frames], 'o-', label='Periodicity Score', markersize=2)
        axes[3].plot(times, [f.get('c1_hnr_score') for f in frames], 'o-', label='HNR Score', markersize=2)
        axes[3].plot(times, [f.get('c1_bw_score') for f in frames], 'o-', label='Bandwidth Score', markersize=2)
        axes[3].plot(times, [f.get('conf1') for f in frames], 'k-', label='Total Confidence F1', linewidth=2)
        axes[3].set_ylabel('F1 Confidence')
        axes[3].set_ylim(0, 1.1)
        axes[3].legend()
        axes[3].grid(True, linestyle='--')

        # 5. Confidence Scores (F2)
        axes[4].plot(times, [f.get('c2_p_score') for f in frames], 'o-', label='Periodicity Score', markersize=2)
        axes[4].plot(times, [f.get('c2_hnr_score') for f in frames], 'o-', label='HNR Score', markersize=2)
        axes[4].plot(times, [f.get('c2_bw_score') for f in frames], 'o-', label='Bandwidth Score', markersize=2)
        axes[4].plot(times, [f.get('conf2') for f in frames], 'k-', label='Total Confidence F2', linewidth=2)
        axes[4].set_ylabel('F2 Confidence')
        axes[4].set_ylim(0, 1.1)
        axes[4].set_xlabel('Time (s)')
        axes[4].legend()
        axes[4].grid(True, linestyle='--')

        plt.tight_layout(rect=[0, 0.03, 1, 0.97])
        buf = BytesIO()
        plt.savefig(buf, format='png')
        buf.seek(0)
        plt.close(fig)
        return buf
    except Exception as error:
        logger.error('diagnostic_chart_create_failed', describe_error(error))
        return create_placeholder_chart(f"Diagnostics: {title}", "Chart generation failed.")


def create_pdf_report(session_id, metrics, chart_urls, debug_info=None, userInfo=None):
    """
    Generates a PDF report from the analysis results with embedded charts and user info.

    Args:
        session_id (str): The session ID for the report.
        metrics (dict): The dictionary of calculated metrics.
        chart_urls (dict): A dictionary of S3 URLs for the generated charts.
        debug_info (dict): A dictionary containing debug data for diagnostic charts.
        userInfo (dict): A dictionary containing user information (userId, userName).

    Returns:
        BytesIO: A BytesIO object containing the PDF.
    """
    logger.info('pdf_report_create_started', {'sessionHash': fingerprint_identifier(session_id)})
    if userInfo is None:
        userInfo = {}
    if debug_info is None:
        debug_info = {}

    try:
        # 文档与样式
        buf = BytesIO()
        doc = SimpleDocTemplate(
            buf,
            pagesize=letter,
            leftMargin=0.5 * inch,
            rightMargin=0.5 * inch,
            topMargin=0.5 * inch,
            bottomMargin=0.5 * inch,
        )
        styles = getSampleStyleSheet()
        # 基础样式
        title_style = ParagraphStyle(
            'TitleCnEn',
            parent=styles['Title'],
            alignment=TA_CENTER,
            fontName=_FONT,
            fontSize=20,
            leading=24,
            spaceAfter=6,
        )
        subtitle_style = ParagraphStyle(
            'Subtitle', parent=styles['Normal'], alignment=TA_CENTER, fontName=_FONT, fontSize=10, leading=14
        )
        h1_style = ParagraphStyle(
            'H1', parent=styles['Heading1'], fontName=_FONT, fontSize=14, leading=18, spaceBefore=6, spaceAfter=4
        )
        h2_style = ParagraphStyle(
            'H2', parent=styles['Heading2'], fontName=_FONT, fontSize=12, leading=16, spaceBefore=4, spaceAfter=2
        )
        text_style = ParagraphStyle(
            'Body', parent=styles['Normal'], fontName=_FONT, fontSize=10, leading=14
        )
        small_style = ParagraphStyle(
            'Small', parent=styles['Normal'], fontName=_FONT, fontSize=8, leading=11, textColor=colors.grey
        )

        def on_page(canv, _doc):
            # 页脚页码
            canv.setFont('Helvetica', 8)
            page_num = _doc.page
            canv.setFillColor(colors.grey)
            canv.drawRightString(_doc.pagesize[0] - 0.75 * inch, 0.5 * inch, f"{page_num}")
            canv.setFillColor(colors.black)

        # Header
        story = []
        story.append(Paragraph(_bilingual("Voice Analysis Report / 声音分析报告"), title_style))
        info_rows = []
        report_time_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S %Z")
        info_rows.append([
            Paragraph(_bilingual("Session ID / 会话ID"), text_style),
            Paragraph(str(session_id), text_style)
        ])
        info_rows.append([
            Paragraph(_bilingual("User / 用户"), text_style),
            Paragraph(
                (
                    f"{(userInfo.get('userName') or userInfo.get('userId') or 'N/A')}"
                    f" ({userInfo.get('userId', 'N/A')})"
                ),
                text_style
            )
        ])
        info_rows.append([
            Paragraph(_bilingual("Report Date / 报告时间"), text_style),
            Paragraph(report_time_utc, text_style)
        ])
        info_tbl = Table(info_rows, colWidths=[1.6*inch, None])
        info_tbl.setStyle(TableStyle([
            ('FONT', (0,0), (-1,-1), _FONT, 10),
            ('VALIGN', (0,0), (-1,-1), 'MIDDLE'),
            ('ALIGN', (0,0), (0,-1), 'RIGHT'),
            ('ROWBACKGROUNDS', (0,0), (-1,-1), [LIGHT_PINK, LIGHT_GRAY]),
            ('GRID', (0,0), (-1,-1), 0.25, colors.lightgrey),
            ('BOTTOMPADDING', (0,0), (-1,-1), 6),
        ]))
        story.append(info_tbl)
        story.append(Spacer(1, 4))
        story.append(Paragraph(_bilingual("Tool / 工具：VFS Tracker Voice Analysis（基于 Parselmouth）"), small_style))
        story.append(Spacer(1, 10))

        # ---- Metrics Section ----
        story.append(Paragraph(_bilingual("Acoustic Metrics / 声学指标"), h1_style))

        measured = metrics.get('measurement_version') == '2.1'
        has_background = metrics.get('spl_reference') == 'recorded_background'

        def _fmt(v):
            """缺失或非有限值物理上不可解释，单位表中保留空缺。"""
            if v is None or isinstance(v, (float, np.floating)) and not np.isfinite(v):
                return '—'
            return f'{v:.2f}' if isinstance(v, (float, np.floating)) else str(v)

        # 标签的中英映射
        label_map = {
            'mpt_s': 'Maximum Phonation Time (s) / 最长发声时间（秒）',
            'f0_mean': 'Mean F0 (Hz) / 平均基频（Hz）',
            'f0_sd': 'F0 Standard Deviation (Hz) / 基频标准差（Hz）',
            'jitter_local_percent': 'Jitter Local (%) / 抖动（%）',
            'shimmer_local_percent': 'Shimmer Local (%) / 闪烁（%）',
            'hnr_db': 'HNR (dB) / 谐噪比（dB）',
            'spl_dbA_est': 'Estimated SPL dB(A) / 估计声压级 dB(A)',
            'duration_s': 'Duration (s) / 时长（秒）',
            'voiced_ratio': 'Voiced Ratio / 发声占比',
            'pause_count': 'Pause Count / 停顿次数',
            'f0_stats': 'F0 Stats / 基频统计',
            'p10': 'P10 (Hz) / 第10百分位（Hz）',
            'median': 'Median (Hz) / 中位数（Hz）',
            'p90': 'P90 (Hz) / 第90百分位（Hz）',
            'f0_min': 'Lowest F0 (P10) / 最低基频（P10）',
            'f0_max': 'Highest F0 (P90) / 最高基频（P90）',
            'spl_min': 'Lowest SPL (P10) / 最低声压级（P10）',
            'spl_max': 'Highest SPL (P90) / 最高声压级（P90）',
            'source_file': 'Source File / 分析源文件',
            'B1': 'F1 Bandwidth (Hz) / F1带宽（Hz）',
            'B2': 'F2 Bandwidth (Hz) / F2带宽（Hz）',
            'B3': 'F3 Bandwidth (Hz) / F3带宽（Hz）',
        }

        if measured:
            label_map.update({
                'mpt_s': 'Longest continuous phonation (s) / 最长连续发声（秒）',
                'total_voiced_s': 'Accumulated voiced time (s) / 累计有声时长（秒）',
                'spl_db': 'Level relative to recorded background (dB) / 相对录制背景声级（dB）',
                'spl_min': 'Relative level P10 (dB) / 相对录制背景声级 P10（dB）',
                'spl_max': 'Relative level P90 (dB) / 相对录制背景声级 P90（dB）',
                'f0_min': 'Observed glide F0 P10 (Hz) / 滑音基频 P10（Hz）',
                'f0_max': 'Observed glide F0 P90 (Hz) / 滑音基频 P90（Hz）',
                'p05': 'P5 (Hz) / 第5百分位（Hz）',
                'p95': 'P95 (Hz) / 第95百分位（Hz）',
                'eligible_frame_count': 'Eligible frames / 候选帧数',
                'voiced_frame_count': 'Voiced frames / 有声帧数',
            })
            if not has_background:
                story.append(Paragraph(_bilingual('Background reference unavailable / 本次缺少可用的背景声参照'), small_style))

        # 分类标题映射
        section_title_map = {
            'sustained': _bilingual('Sustained Vowel / 持续元音'),
            'reading': _bilingual('Reading / 朗读'),
            'spontaneous': _bilingual('Spontaneous Speech / 自发语音'),
            'vrp': _bilingual('Voice Range Profile / 声音范围图'),
        }

        quality_reason_labels = {
            'no_voiced_take': 'No voiced recording / 没有可用的有声录音',
            'no_stable_window': 'No stable vowel window / 未找到稳定元音片段',
            'too_few_periods': 'Too few periods / 有效周期不足',
            'not_measurable': 'Unmeasurable / 无法可靠测量',
            'analysis_error': 'Calculation failed / 本项计算失败',
        }

        def add_metric_block(name, data):
            if not isinstance(data, dict):
                story.append(Paragraph(f"{section_title_map.get(name, name.title())}: {_fmt(data)}", text_style))
                return
            rows = []
            missing = (data.get('quality') or {}).get('missing_reasons') or {}
            for k, v in data.items():
                if measured and (k == 'spl_dbA_est' or k not in label_map):
                    continue
                if measured and k in ('spl_db', 'spl_min', 'spl_max') and not has_background:
                    v = None
                # [CN] 控制报告展示：隐藏内部诊断/解释字段，避免对用户造成不必要干扰。
                if k in [
                    'formants_low', 'formants_high', 'bins', 'formant_analysis_failed',
                    'formants_sustained', 'best_segment_time',
                    'formant_analysis_reason_low', 'formant_analysis_reason_high', 'formant_analysis_reason_sustained',
                    'envelope_kind', 'interpretation',
                ]:
                    continue
                if isinstance(v, dict):
                    # 展开二级
                    rows.append([
                        Paragraph(_bilingual(label_map.get(k, k.replace('_', ' ').title())), text_style),
                        Paragraph('', text_style),
                    ])
                    for sk, sv in v.items():
                        rows.append([
                            Paragraph(_bilingual(f"• {label_map.get(sk, sk.upper())}"), text_style),
                            Paragraph(_fmt(sv), text_style),
                        ])
                else:
                    rows.append([
                        Paragraph(_bilingual(label_map.get(k, k.replace('_', ' ').title())), text_style),
                        Paragraph(_fmt(v) if v is not None or k not in missing else _bilingual(quality_reason_labels.get(missing[k], 'Unavailable / 无可用测量')), text_style),
                    ])
            if not rows:
                return
            tbl = Table(rows, colWidths=[3.0*inch, None], hAlign='LEFT')
            tbl.setStyle(TableStyle([
                ('FONT', (0,0), (-1,-1), _FONT, 10),
                ('VALIGN', (0,0), (-1,-1), 'TOP'),
                ('ROWSPACING', (0,0), (-1,-1), 2),
                ('ROWBACKGROUNDS', (0,0), (-1,-1), [LIGHT_PINK, LIGHT_GRAY]),
                ('GRID', (0,0), (-1,-1), 0.25, colors.lightgrey),
            ]))
            story.append(Paragraph(section_title_map.get(name, name.replace('_',' ').title()), h2_style))
            story.append(tbl)
            story.append(Spacer(1, 6))

        def add_voice_tasks_table(reading_data, spontaneous_data):
            """Combine reading and spontaneous metrics into a single table."""
            if not reading_data and not spontaneous_data:
                return
            header = [
                Paragraph("", text_style),
                Paragraph(_bilingual("Reading / 朗读"), text_style),
                Paragraph(_bilingual("Spontaneous Speech / 自发语音"), text_style),
            ]
            rows = [header]
            keys = set()
            if isinstance(reading_data, dict):
                keys |= set(reading_data.keys())
            if isinstance(spontaneous_data, dict):
                keys |= set(spontaneous_data.keys())
            for k in sorted(keys):
                if measured and k not in label_map:
                    continue
                rv = reading_data.get(k) if isinstance(reading_data, dict) else None
                sv = spontaneous_data.get(k) if isinstance(spontaneous_data, dict) else None
                if isinstance(rv, dict) or isinstance(sv, dict):
                    rows.append([
                        Paragraph(_bilingual(label_map.get(k, k.replace('_', ' ').title())), text_style),
                        Paragraph("", text_style),
                        Paragraph("", text_style),
                    ])
                    subkeys = set(rv.keys() if isinstance(rv, dict) else []) | set(sv.keys() if isinstance(sv, dict) else [])
                    for sk in sorted(subkeys):
                        rv_sub = rv.get(sk) if isinstance(rv, dict) else None
                        sv_sub = sv.get(sk) if isinstance(sv, dict) else None
                        rows.append([
                            Paragraph(_bilingual(f"• {label_map.get(sk, sk.upper())}"), text_style),
                            Paragraph(_fmt(rv_sub) if rv_sub is not None else '-', text_style),
                            Paragraph(_fmt(sv_sub) if sv_sub is not None else '-', text_style),
                        ])
                else:
                    rows.append([
                        Paragraph(_bilingual(label_map.get(k, k.replace('_', ' ').title())), text_style),
                        Paragraph(_fmt(rv) if rv is not None else '-', text_style),
                        Paragraph(_fmt(sv) if sv is not None else '-', text_style),
                    ])
            tbl = Table(rows, colWidths=[2.8*inch, 1.2*inch, 1.2*inch])
            tbl.setStyle(TableStyle([
                ('FONT', (0,0), (-1,-1), _FONT, 10),
                ('VALIGN', (0,0), (-1,-1), 'TOP'),
                ('ROWSPACING', (0,0), (-1,-1), 2),
                ('ROWBACKGROUNDS', (0,1), (-1,-1), [LIGHT_PINK, LIGHT_GRAY]),
                ('GRID', (0,0), (-1,-1), 0.25, colors.lightgrey),
            ]))
            story.append(Paragraph(_bilingual("Voice Tasks / 语音任务"), h2_style))
            story.append(tbl)
            story.append(Spacer(1, 6))

        def add_questionnaire_table(scores):
            """Render subjective questionnaire scores as 2-row table.

            First row lists the questionnaire names, second row shows the
            corresponding results."""
            if not scores:
                return
            names, values = [], []
            for k, v in scores.items():
                names.append(Paragraph(k.upper(), text_style))
                if isinstance(v, dict):
                    detail = ", ".join([f"{sk.upper()}: {_fmt(sv)}" for sk, sv in v.items()])
                    values.append(Paragraph(detail, text_style))
                else:
                    values.append(Paragraph(_fmt(v), text_style))
            while len(names) < 4:
                names.append(Paragraph("", text_style))
                values.append(Paragraph("", text_style))
            qt = Table([names, values], colWidths=[doc.width/4.0]*4)
            qt.setStyle(TableStyle([
                ('FONT', (0,0), (-1,-1), _FONT, 10),
                ('VALIGN', (0,0), (-1,-1), 'MIDDLE'),
                ('ALIGN', (0,0), (-1,-1), 'CENTER'),
                ('ROWBACKGROUNDS', (0,0), (-1,-1), [LIGHT_PINK, LIGHT_GRAY]),
                ('GRID', (0,0), (-1,-1), 0.25, colors.lightgrey),
            ]))
            story.append(Paragraph(_bilingual("Subjective Questionnaires / 主观量表"), h2_style))
            story.append(qt)
            story.append(Spacer(1, 6))

        # ---- Chart Embedding Utilities ----
        def parse_s3_url(url: str):
            if not url or not url.startswith('s3://'):
                return None, None
            parts = url[5:].split('/', 1)
            return (parts[0], parts[1]) if len(parts) == 2 else (None, None)

        s3_endpoint = _resolve_artifacts_s3_endpoint()
        s3 = boto3.client('s3', endpoint_url=s3_endpoint) if s3_endpoint else boto3.client('s3')

        def embed_chart(key_name: str, title: str, caption: str, max_height=None, scale_ratio=1.0):
            """Create a flowable for a chart image from S3 with optional caption.

            Args:
                key_name: lookup key for the chart URL.
                title: chart title displayed above the image.
                caption: small text shown underneath.
                max_height: optional maximum height constraint in points.
                scale_ratio: extra multiplier applied to the final scale.  This
                    can be used to shrink a chart (e.g., 0.9 for 90% size).
            """
            url = chart_urls.get(key_name)
            bkt, obj_key = parse_s3_url(url) if url else (None, None)
            elements = [Paragraph(_bilingual(title), h2_style), Spacer(1, 4)]
            img_buf = None
            if bkt:
                try:
                    obj = s3.get_object(Bucket=bkt, Key=obj_key)
                    img_buf = BytesIO(obj['Body'].read())
                except Exception as error:
                    logger.error('chart_embed_failed', describe_error(error))
            if img_buf is None:
                img_buf = create_placeholder_chart(title.split(' / ')[0], 'Chart unavailable. / 图表不可用')
            img = RLImage(img_buf)
            img.hAlign = 'CENTER'
            iw, ih = img.imageWidth, img.imageHeight
            max_w = doc.width
            max_h_default = doc.height - 1.2 * inch
            max_h_val = max_height if max_height is not None else max_h_default
            scale = min(max_w/iw, max_h_val/ih, 1.0) * scale_ratio
            img.drawWidth, img.drawHeight = iw * scale, ih * scale
            elements.append(img)
            if caption:
                elements.append(Spacer(1, 2))
                elements.append(Paragraph(_bilingual(caption), small_style))
            return KeepTogether(elements)

        # ---- Subjective Questionnaires moved to first page ----
        questionnaire_scores = metrics.get('questionnaires')

        # ---- Sustained Vowel ----
        sustained_data = metrics.get('sustained')
        if sustained_data:
            add_metric_block('sustained', sustained_data)
            if measured:
                quality = sustained_data.get('quality') or {}
                story.append(Paragraph(_bilingual(
                    'Stable vowel window (s), periods / 稳态分析区间（秒）、有效周期数'
                ) + f"  {_fmt(quality.get('start_s'))} – {_fmt(quality.get('end_s'))}, {_fmt(quality.get('period_count'))}", small_style))
            story.append(
                embed_chart(
                    'timeSeries',
                    'Time Series Waveform & F0 / 波形与基频',
                    'Based on sustained vowel recording / 基于持续元音录音',
                )
            )
            # 主观量表移至第一页，与持续元音结果同页呈现
            if questionnaire_scores:
                add_questionnaire_table(questionnaire_scores)
            # 第一页结束
            story.append(PageBreak())

        # ---- Voice Tasks with VRP on same page ----
        reading_data = metrics.get('reading') if isinstance(metrics.get('reading'), dict) else {}
        spontaneous_data = metrics.get('spontaneous') if isinstance(metrics.get('spontaneous'), dict) else {}
        vrp_data = metrics.get('vrp') if isinstance(metrics.get('vrp'), dict) else {}
        if reading_data or spontaneous_data or vrp_data:
            if reading_data or spontaneous_data:
                add_voice_tasks_table(reading_data, spontaneous_data)
            if vrp_data:
                add_metric_block('vrp', vrp_data)
                story.append(
                    embed_chart(
                        'vrp',
                        'Voice Range Profile (VRP) / 声音范围图',
                        'Based on glide exercises / 基于滑音练习',
                        # Further reduce chart size so VRP and Voice Tasks share a page comfortably
                        scale_ratio=0.75,
                    )
                )
            # 语音任务与VRP共用一页
            story.append(PageBreak())

        # ---- Formant Analysis ----
        # 顶层：最低/最高音；sustained 节点：持续元音
        sustained_metrics = metrics.get('sustained', {}) if isinstance(metrics.get('sustained'), dict) else {}

        formant_low = metrics.get('formants_low') or {}
        formant_high = metrics.get('formants_high') or {}
        formant_sustained = sustained_metrics.get('formants_sustained') or {}

        # formant_analysis_failed 的标记是在 sustained 节点里设的（沿用你的逻辑）
        formant_failed = sustained_metrics.get('formant_analysis_failed')

        try:
            formant_section = [Paragraph(_bilingual("Formant Analysis / 共振峰分析"), h2_style)]

            headers = [
                Paragraph("", text_style),
                Paragraph(_bilingual("Soft vowel / 低音量元音" if measured else "Lowest Note / 最低音"), text_style),
                Paragraph(_bilingual("Loud vowel / 高音量元音" if measured else "Highest Note / 最高音"), text_style),
                Paragraph(_bilingual("Sustained Vowel / 持续元音"), text_style),
            ]
            rows = [headers]
            formant_labels = [
                ('f0_median' if measured else 'f0_mean', 'Anchor median F0 (Hz) / 锚点基频中位数（Hz）' if measured else 'Mean F0 (Hz) / 平均基频（Hz）'),
                ('F1', 'F1 (Hz) / F1（Hz）'), ('B1', 'B1 (Hz) / B1 带宽（Hz）'),
                ('F2', 'F2 (Hz) / F2（Hz）'), ('B2', 'B2 (Hz) / B2 带宽（Hz）'),
                ('F3', 'F3 (Hz) / F3（Hz）'), ('B3', 'B3 (Hz) / B3 带宽（Hz）'),
                ('spl_dbA_est', label_map['spl_db'] if measured else 'SPL dB(A) / 声压级 dB(A)'),
            ]
            for key, label in formant_labels:
                rows.append([
                    Paragraph(_bilingual(label), text_style),
                    *[Paragraph(_fmt(None if measured and key == 'spl_dbA_est' and not has_background else block.get(key)), text_style)
                      for block in (formant_low, formant_high, formant_sustained)],
                ])
            if measured:
                for peak in ('F1', 'F2', 'F3'):
                    cells = [Paragraph(_bilingual(f'{peak} coverage / {peak} 有效帧覆盖率'), text_style)]
                    for block in (formant_low, formant_high, formant_sustained):
                        fraction = (block.get('coverage') or {}).get(peak)
                        count = (block.get('valid_frames') or {}).get(peak)
                        cells.append(Paragraph('—' if fraction is None else f'{fraction * 100:.0f}% ({_fmt(count)})', text_style))
                    rows.append(cells)
            ft = Table(rows, colWidths=[2.2*inch, 1.2*inch, 1.2*inch, 1.2*inch])
            ft.setStyle(TableStyle([
                ('FONT', (0,0), (-1,-1), _FONT, 10),
                ('ROWBACKGROUNDS', (0,0), (-1,-1), [LIGHT_PINK, LIGHT_GRAY]),
                ('GRID', (0,0), (-1,-1), 0.25, colors.lightgrey),
                ('VALIGN', (0,0), (-1,-1), 'MIDDLE'),
            ]))
            formant_section.append(ft)

            formant_section.append(Spacer(1, 6))

            if not formant_failed:
                formant_section.append(
                    embed_chart(
                        'formant',
                        'F1-F2 Vowel Space / F1-F2 元音空间',
                        'Soft and loud vowel anchors / 轻声、响声元音锚点' if measured else 'Based on lowest & highest note / 基于最低与最高音',
                        max_height=3.0*inch,
                    )
                )

            formant_section.append(Spacer(1, 4))
            formant_section.append(
                embed_chart(
                    'formant_spl_spectrum',
                    'Formants and relative level / 共振峰与相对背景声级' if measured else 'Formant-SPL Spectrum / 共振峰-声压谱',
                    'Primary: soft/loud sustained anchors; Exploratory: read/free frame cloud (non-causal) / 主分析：轻声/响声稳态锚点；探索补充：朗读/自由发音帧云图（非因果）',
                    max_height=3.0*inch,
                )
            )
            formant_section.append(Spacer(1, 6))
            story.append(KeepTogether(formant_section))
        except Exception as error:
            logger.error('formant_section_render_failed', describe_error(error))
            story.append(Paragraph("<b>Formant Analysis / 共振峰分析</b>", h2_style))
            story.append(Paragraph("An unexpected error occurred while generating the formant table and charts.", text_style))

        # --- Diagnostics Page ---
        if debug_info:
            story.append(PageBreak())
            story.append(Paragraph(_bilingual("Analysis Diagnostics / 分析诊断信息"), title_style))
            story.append(Spacer(1, 12))

            for key, data in debug_info.items():
                if not data: continue  # 不再要求必须有 'frames'，create_diagnostic_charts 会兼容 'best_window_frames'
                title_map = {'sustained': 'Sustained Vowel', 'low_note': 'Lowest Note', 'high_note': 'Highest Note'}
                chart_buf = create_diagnostic_charts(data, title_map.get(key, key.replace('_', ' ').title()))
                if chart_buf:
                    img = RLImage(chart_buf)
                    img.hAlign = 'CENTER'
                    iw, ih = img.imageWidth, img.imageHeight
                    scale = min(doc.width / iw, (doc.height / 2.5) / ih, 1.0) # Allow slightly more height
                    img.drawWidth, img.drawHeight = iw * scale, ih * scale
                    story.append(img)
                    story.append(Spacer(1, 12))

        # 构建 PDF
        doc.build(story, onFirstPage=on_page, onLaterPages=on_page)
        buf.seek(0)
        logger.info('pdf_report_created', {'sessionHash': fingerprint_identifier(session_id)})
        return buf

    except Exception as error:
        logger.error('pdf_report_create_failed', {
            'sessionHash': fingerprint_identifier(session_id),
            **describe_error(error),
        })
        return None
