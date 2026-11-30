"""
[CN] Online Praat Analysis v2 重构分析管线。

设计目标：
1) 统一帧级 CSV 数据出口（可重现）
2) VRP：glissando 帧级散点 + 半音分箱包络 + soft/loud 锚点
3) Formant–SPL：以 soft/loud 稳态为主，read/free 仅探索性补充
4) 默认使用 filtered autocorrelation + Formant(burg)
"""
from __future__ import annotations

import csv
import json
import math
import os
from dataclasses import dataclass, asdict
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

import librosa
import numpy as np
import parselmouth  # type: ignore
from parselmouth.praat import call  # type: ignore

from artifacts import create_pdf_report, create_formant_chart, create_placeholder_chart, create_time_series_chart
from artifacts_refactor_v2 import create_formant_spl_expanded_chart_v2, create_vrp_chart_v2
from structured_logging import create_structured_logger, describe_error

logger = create_structured_logger('online-praat-analysis.pipeline-v2')


@dataclass
class Params:
    """[CN] v2 管线参数配置。"""
    time_step: float = 0.01

    # Pitch
    pitch_method: str = 'filtered_ac'
    pitch_floor: float = 50.0
    pitch_top: float = 800.0
    max_candidates: int = 15
    very_accurate: bool = False
    attenuation_at_top: float = 0.03
    silence_threshold: float = 0.09
    voicing_threshold: float = 0.50
    octave_cost: float = 0.055
    octave_jump_cost: float = 0.35
    voiced_unvoiced_cost: float = 0.14

    # Raw AC (optional)
    pitch_ceiling_raw: float = 600.0
    silence_threshold_raw: float = 0.03
    voicing_threshold_raw: float = 0.45
    octave_cost_raw: float = 0.01

    # Intensity
    intensity_pitch_floor: float = 50.0
    subtract_mean: bool = True

    # Formant (burg)
    n_formants: float = 5.0
    # [CN] formant_ceiling / window_length 设为 None 表示使用 per-file 自适应选择
    # （由 _pick_formant_params 根据文件的 F0 中位数决定），
    # 显式赋值时跳过自适应、使用固定值
    formant_ceiling: Optional[float] = None
    window_length: Optional[float] = None
    pre_emphasis_from: float = 50.0

    # QC
    qc_voicing_prob_min: float = 0.60
    qc_f0_high_risk_hz: float = 200.0
    formant_reacquire_frames: int = 3
    mpt_bridge_s: float = 0.05
    quality_min_s: float = 0.30
    quality_window_s: float = 1.0


@dataclass
class Calibration:
    """[CN] SPL 校准配置。"""
    mode: str = 'relative'  # absolute / relative
    noise_spl_db: Optional[float] = None
    calibration_offset_db: float = 0.0
    spl_kind: str = 'uncalibrated'


def _safe_float(x) -> float:
    """[CN] 将输入安全转为 float，不可用则 NaN。"""
    try:
        v = float(x)
        return v if np.isfinite(v) else np.nan
    except Exception:
        return np.nan


def _build_pitch(sound: parselmouth.Sound, p: Params):
    """[CN] 构建 Pitch 对象。"""
    if p.pitch_method == 'filtered_ac':
        return call(
            sound,
            'To Pitch (filtered autocorrelation)',
            p.time_step,
            p.pitch_floor,
            p.pitch_top,
            p.max_candidates,
            'yes' if p.very_accurate else 'no',
            p.attenuation_at_top,
            p.silence_threshold,
            p.voicing_threshold,
            p.octave_cost,
            p.octave_jump_cost,
            p.voiced_unvoiced_cost,
        )
    if p.pitch_method == 'raw_ac':
        return call(
            sound,
            'To Pitch (raw autocorrelation)',
            p.time_step,
            p.pitch_floor,
            p.pitch_ceiling_raw,
            p.max_candidates,
            'yes' if p.very_accurate else 'no',
            p.silence_threshold_raw,
            p.voicing_threshold_raw,
            p.octave_cost_raw,
            p.octave_jump_cost,
            p.voiced_unvoiced_cost,
        )
    raise ValueError(f'Unknown pitch_method: {p.pitch_method}')


def _compute_calibration_offset(noise_intensity_db: float, calib: Calibration) -> Calibration:
    """[CN] 计算 calibration_offset_db。返回新的 Calibration 实例，不修改输入。

    :param noise_intensity_db: 噪声录音的平均强度 (dB)。
    :param calib: 原始校准配置（不会被修改）。
    :return: 带有计算后 offset 的新 Calibration 实例。
    """
    if not np.isfinite(noise_intensity_db):
        return Calibration()
    if calib.mode == 'absolute':
        if calib.noise_spl_db is None:
            raise ValueError('absolute calibration requires noise_spl_db')
        return Calibration(
            mode=calib.mode,
            noise_spl_db=calib.noise_spl_db,
            calibration_offset_db=float(calib.noise_spl_db - noise_intensity_db),
            spl_kind='absolute',
        )
    else:
        return Calibration(
            mode=calib.mode,
            noise_spl_db=calib.noise_spl_db,
            calibration_offset_db=float(-noise_intensity_db),
            spl_kind='relative',
        )


def _estimate_noise_intensity_db(noise_wav: str, p: Params) -> float:
    """[CN] 估计噪声录音均值强度。"""
    snd = parselmouth.Sound(noise_wav)
    if snd.n_channels > 1:
        snd = snd.convert_to_mono()
    if not np.any(snd.values):  # A digitally muted input gives no acoustic reference.
        return np.nan
    intensity = call(snd, 'To Intensity', p.intensity_pitch_floor, p.time_step, 'yes' if p.subtract_mean else 'no')
    mean_db = _safe_float(call(intensity, 'Get mean', snd.xmin, snd.xmax, 'energy'))
    return float(mean_db)


def _task_from_s3_key(s3_key: str) -> str:
    """
    [CN] 由 S3 key 推断任务标签。

    规则（单路径）：
    - step 4 强制解释为 soft/loud：4_1 => soft_a, 4_2 => loud_a
    """
    if not s3_key:
        return 'unknown'

    parts = s3_key.split('/')
    try:
        step_id = parts[-2]
    except Exception:
        return 'unknown'

    file_name = os.path.basename(s3_key)

    if step_id == '1':
        if file_name.startswith('1_1'):
            return 'noise'
        if file_name.startswith('1_2'):
            return 'calibration_read'
        return 'step1_other'
    if step_id == '2':
        return 'vowel_mpt'
    if step_id == '3':
        if file_name.startswith('3_1') or file_name.startswith('3_2'):
            return 'glide_up'
        if file_name.startswith('3_3') or file_name.startswith('3_4'):
            return 'glide_down'
        return 'glide_unknown'
    if step_id == '4':
        if file_name.startswith('4_1'):
            return 'soft_a'
        if file_name.startswith('4_2'):
            return 'loud_a'
        return 'step4_unmapped'
    if step_id == '5':
        return 'read'
    if step_id == '6':
        return 'free'
    return 'unknown'


def _pick_formant_params(f0_median: float) -> Tuple[float, float]:
    """[CN] 根据 F0 中位数选择 Praat 推荐的共振峰分析参数。

    Praat 推荐 3 个档位（对应 LPC 分析带宽 = 2 × ceiling）：
    - 5000 Hz：成年男性（F0 < 200 Hz），窗长 0.025s
    - 5500 Hz：成年女性 / 跨性别者（200 ≤ F0 < 300 Hz），窗长 0.030s
    - 8000 Hz：儿童 / 极高音（F0 ≥ 300 Hz），窗长 0.035s

    窗长随 ceiling 增大而加长，以保证高 F0 声音的频率分辨率。

    :param f0_median: 该文件的 F0 中位数（Hz），NaN 或 ≤ 0 时回退到 5500。
    :return: (formant_ceiling, window_length) 元组。
    """
    if not np.isfinite(f0_median) or f0_median <= 0:
        # [CN] 无法判断音域时取中间档，最大化兼容性
        return 5500.0, 0.030
    if f0_median < 200.0:
        return 5000.0, 0.025
    if f0_median < 300.0:
        return 5500.0, 0.030
    return 8000.0, 0.035


def _extract_frames(
    sound: parselmouth.Sound,
    p: Params,
    calib: Calibration,
    file_id: str,
    task: str,
) -> List[Dict]:
    """[CN] 提取统一帧级特征。"""
    if sound.n_channels > 1:
        sound = sound.convert_to_mono()

    pitch = _build_pitch(sound, p)
    intensity = call(sound, 'To Intensity', p.intensity_pitch_floor, p.time_step, 'yes' if p.subtract_mean else 'no')

    # [CN] per-file 自适应：先从 pitch 取 F0 中位数，再选择 ceiling / window_length；
    # 若 Params 显式指定了值，则跳过自适应
    if p.formant_ceiling is not None and p.window_length is not None:
        fc, wl = p.formant_ceiling, p.window_length
    else:
        pitch_vals = pitch.selected_array['frequency']
        voiced = pitch_vals[pitch_vals > 0]
        f0_med = float(np.median(voiced)) if voiced.size > 0 else np.nan
        fc, wl = _pick_formant_params(f0_med)
        logger.debug('adaptive_formant_parameters_selected')

    formant = call(
        sound,
        'To Formant (burg)',
        p.time_step,
        p.n_formants,
        fc,
        wl,
        p.pre_emphasis_from,
    )

    pitch_arr = pitch.selected_array
    pitch_freq = pitch_arr['frequency']

    # [CN] 兼容不同 Parselmouth 版本下 `selected_array` 的结构：
    # - 可能是 dict-like
    # - 也可能是 numpy structured array（需从 dtype.names 判断字段）
    pitch_has_strength = False
    try:
        if isinstance(pitch_arr, dict):
            pitch_has_strength = 'strength' in pitch_arr
        else:
            dtype_names = getattr(getattr(pitch_arr, 'dtype', None), 'names', None)
            pitch_has_strength = bool(dtype_names and ('strength' in dtype_names))
    except Exception:
        pitch_has_strength = False

    pitch_strength = pitch_arr['strength'] if pitch_has_strength else np.full_like(pitch_freq, np.nan)

    n = int(call(intensity, 'Get number of frames'))
    rows: List[Dict] = []


    for i in range(1, n + 1):
        t = _safe_float(call(intensity, 'Get time from frame number', i))
        inten = _safe_float(call(intensity, 'Get value in frame', i))
        spl = inten + calib.calibration_offset_db if calib.spl_kind != 'uncalibrated' else np.nan

        pf = _safe_float(call(pitch, 'Get frame number from time', t))
        pf_i = int(round(pf)) if np.isfinite(pf) else -1

        f0 = np.nan
        vprob = np.nan
        if 1 <= pf_i <= len(pitch_freq):
            f0 = _safe_float(pitch_freq[pf_i - 1])
            if f0 == 0.0:
                f0 = np.nan
            vprob = _safe_float(pitch_strength[pf_i - 1])

        f1 = _safe_float(call(formant, 'Get value at time', 1, t, 'Hertz', 'Linear'))
        f2 = _safe_float(call(formant, 'Get value at time', 2, t, 'Hertz', 'Linear'))
        f3 = _safe_float(call(formant, 'Get value at time', 3, t, 'Hertz', 'Linear'))
        b1 = _safe_float(call(formant, 'Get bandwidth at time', 1, t, 'Hertz', 'Linear'))
        b2 = _safe_float(call(formant, 'Get bandwidth at time', 2, t, 'Hertz', 'Linear'))
        b3 = _safe_float(call(formant, 'Get bandwidth at time', 3, t, 'Hertz', 'Linear'))

        raw_formants = {'f1_raw_hz': f1, 'f2_raw_hz': f2, 'f3_raw_hz': f3}
        qc_flags = []
        if np.isfinite(vprob) and vprob < p.qc_voicing_prob_min:
            qc_flags.append('low_voicing_prob')
        if np.isfinite(f1) and not (150.0 <= f1 <= 1200.0):
            qc_flags.append('formant_out_of_range_f1')
            f1 = np.nan
        if np.isfinite(f2) and not (500.0 <= f2 <= 3500.0):
            qc_flags.append('formant_out_of_range_f2')
            f2 = np.nan
        if np.isfinite(f3) and not (1500.0 <= f3 <= 4500.0):
            qc_flags.append('formant_out_of_range_f3')
            f3 = np.nan
        if np.isfinite(b1) and not (20.0 <= b1 <= 1200.0):
            qc_flags.append('bandwidth_out_of_range_b1')
            b1 = np.nan
        if np.isfinite(b2) and not (20.0 <= b2 <= 1600.0):
            qc_flags.append('bandwidth_out_of_range_b2')
            b2 = np.nan
        if np.isfinite(b3) and not (20.0 <= b3 <= 2000.0):
            qc_flags.append('bandwidth_out_of_range_b3')
            b3 = np.nan
        if np.isfinite(f0) and f0 > p.qc_f0_high_risk_hz:
            qc_flags.append('high_f0_risk')

        rows.append(
            {
                **raw_formants,
                'file': file_id,
                'intensity_db_unreferenced': inten,
                'formant_ceiling_hz': fc,
                'formant_window_s': wl,
                'task': task,
                'time_s': float(t) if np.isfinite(t) else np.nan,
                'f0_hz': float(f0) if np.isfinite(f0) else np.nan,
                'voicing_prob': float(vprob) if np.isfinite(vprob) else np.nan,
                'f1_hz': float(f1) if np.isfinite(f1) else np.nan,
                'f2_hz': float(f2) if np.isfinite(f2) else np.nan,
                'f3_hz': float(f3) if np.isfinite(f3) else np.nan,
                'b1_hz': float(b1) if np.isfinite(b1) else np.nan,
                'b2_hz': float(b2) if np.isfinite(b2) else np.nan,
                'b3_hz': float(b3) if np.isfinite(b3) else np.nan,
                'spl_db': float(spl) if np.isfinite(spl) else np.nan,
                'calibration_offset_db': float(calib.calibration_offset_db),
                'spl_kind': calib.spl_kind,
                'sr_hz': float(sound.sampling_frequency),
                'params_json': '',
                'qc_flags': '|'.join(qc_flags) if qc_flags else '',
            }
        )

    for row in rows:
        row['f0_accepted'] = _is_voiced(row, p)
    _filter_formant_tracks(rows, p)

    # [CN] QC 帧级汇总日志：统计各 flag 触发次数和占比，
    # 帮助调试共振峰参数问题（如 ceiling 过高导致大面积 NaN）
    if rows:
        flag_counter: Dict[str, int] = {}
        flagged_frame_count = 0
        for r in rows:
            flags_str = r.get('qc_flags', '')
            if flags_str:
                flagged_frame_count += 1
                for f in flags_str.split('|'):
                    flag_counter[f] = flag_counter.get(f, 0) + 1
        total = len(rows)
        if flag_counter:
            logger.warning('frame_quality_flags_detected', {
                'flaggedFrameCount': flagged_frame_count,
                'frameCount': total,
                'flagCategoryCount': len(flag_counter),
            })

        # [CN] 检查共振峰 NaN 占比：即使未触发 QC flag，Praat 本身也可能返回 NaN
        f1_nan = sum(1 for r in rows if not np.isfinite(r.get('f1_hz', np.nan)))
        f2_nan = sum(1 for r in rows if not np.isfinite(r.get('f2_hz', np.nan)))
        if f1_nan > total * 0.5 or f2_nan > total * 0.5:
            logger.warning('formant_missing_rate_high', {
                'f1MissingCount': f1_nan,
                'f2MissingCount': f2_nan,
                'frameCount': total,
            })

    return rows


def _is_voiced(row, p):
    """判定统一帧是否为可信有声帧，供摘要、MPT、锚点和 CSV 使用。"""
    f0 = _safe_float(row.get('f0_hz'))
    strength = _safe_float(row.get('voicing_prob'))
    return bool(np.isfinite(f0) and f0 > 0 and np.isfinite(strength) and strength >= p.qc_voicing_prob_min)


def _add_flag(row, flag):
    """在帧级质控字段中追加原因，保留先前的标记。"""
    row['qc_flags'] = '|'.join(filter(None, (row.get('qc_flags', ''), flag)))


def _filter_formant_tracks(rows, p):
    """剔除孤立跳变，多帧支持新轨迹时重新捕获，遇到无声或缺测则重置。"""
    for peak, max_jump in (('f1', 300.0), ('f2', 500.0), ('f3', 700.0)):
        key = peak + '_hz'
        bandwidth_key = 'b' + peak[1] + '_hz'
        last = None
        pending = []
        for row in rows:
            value = row[key]
            if not _is_voiced(row, p) or not np.isfinite(value):
                row[key] = row[bandwidth_key] = np.nan
                last = None
                pending.clear()
                continue
            if last is not None and abs(value - last) <= max_jump:
                last = value
                pending.clear()
                continue
            if pending and abs(value - pending[0][1]) > max_jump:
                pending.clear()
            pending.append((row, value, row[bandwidth_key]))
            row[key] = row[bandwidth_key] = np.nan
            _add_flag(row, ('pending_' if last is None else 'jump_') + peak)
            if len(pending) >= p.formant_reacquire_frames:
                for candidate, freq, bandwidth in pending:
                    candidate[key], candidate[bandwidth_key] = freq, bandwidth
                    _add_flag(candidate, 'reacquired_' + peak)
                last = value
                pending.clear()


def _phonation_runs(rows, p):
    """返回包含首尾帧的区间，只合并两侧有声且不超过允许时长的检测空洞。"""
    voiced = [i for i, row in enumerate(rows) if _is_voiced(row, p)]
    if not voiced:
        return [], 0
    runs = []
    first = previous = voiced[0]
    for idx in voiced[1:]:
        if rows[idx]['time_s'] - rows[previous]['time_s'] > p.mpt_bridge_s + p.time_step + 1e-8:
            runs.append((first, previous))
            first = idx
        previous = idx
    return runs + [(first, previous)], len(voiced)


def _run_duration(rows, run, p):
    """按首尾帧中心和帧步长计算连续发声段的秒数。"""
    start, end = run
    return rows[end]['time_s'] - rows[start]['time_s'] + p.time_step


def _sustained_take(rows, p):
    """先比较最长连续发声时长，再比较有声帧总数，所有指标共用获选录音。"""
    takes = {}
    for row in rows:
        if row['task'] == 'vowel_mpt':
            takes.setdefault(row['file'], []).append(row)
    best = ([], None, 0)
    best_score = (0.0, 0)
    for name in sorted(takes):
        take = takes[name]
        runs, count = _phonation_runs(take, p)
        if runs:
            run = max(runs, key=lambda r: _run_duration(take, r, p))
            score = (round(_run_duration(take, run, p), 6), count)
            if score > best_score:
                best, best_score = (take, run, count), score
    return best


def _pitch_summary(rows, p):
    """基于同一批可信帧计算 Hz 算术均值、标准差、分位数与覆盖率。"""
    values = np.array([r['f0_hz'] for r in rows if _is_voiced(r, p)])
    keys = ('p05', 'p10', 'median', 'p90', 'p95')
    quantiles = np.percentile(values, [5, 10, 50, 90, 95]).round(2).tolist() if values.size else [None] * 5
    return {
        'f0_mean': round(float(np.mean(values)), 2) if values.size else None,
        'f0_sd': round(float(np.std(values)), 2) if values.size else None,
        'f0_stats': dict(zip(keys, quantiles)),
        'eligible_frame_count': len(rows), 'voiced_frame_count': int(values.size),
        'voiced_ratio': round(float(values.size / len(rows)), 2) if rows else None,
    }


def _speech_summary(rows, file_path, p):
    """复用导出的音高轨迹，仅为总时长及能量停顿数读取原始录音。"""
    result = _pitch_summary(rows, p)
    y, sr = librosa.load(file_path, sr=None)
    intervals = librosa.effects.split(y, top_db=40)
    result.update(duration_s=round(len(y) / sr, 2), pause_count=max(0, len(intervals) - 1))
    return result


def _mad_filtered(values: np.ndarray) -> np.ndarray:
    """[CN] 基于 MAD 的稳健去极值。"""
    if values.size < 5:
        return values
    med = np.nanmedian(values)
    mad = np.nanmedian(np.abs(values - med))
    if not np.isfinite(mad) or mad == 0:
        return values
    return values[np.abs(values - med) <= 3.0 * mad]


def _compute_vrp(glide_rows: List[Dict], p: Optional[Params] = None) -> Dict:
    """[CN] 计算 VRP 包络与摘要指标。"""
    if not glide_rows:
        return {'error': 'no_glide_rows'}

    f0 = np.asarray([r.get('f0_hz', np.nan) for r in glide_rows], dtype=float)
    spl = np.asarray([r.get('spl_db', np.nan) for r in glide_rows], dtype=float)
    p = p or Params()

    # [CN] voicing_prob 来自 Praat Pitch 对象的 strength 通道。使用 filtered_autocorrelation
    # 时该通道始终存在；voicing_prob 为 NaN 表示该帧未检测到语音（静默段、帧索引越界）。
    # 过滤掉这些帧是正确行为——用户没说话时不应产生分析结果。
    voiced = np.asarray([_is_voiced(r, p) for r in glide_rows], dtype=bool)
    f0, spl = f0[voiced], spl[voiced]
    if not f0.size:
        return {'error': 'no_valid_voiced_glide_frames'}
    low_f0, high_f0 = np.percentile(f0, [10, 90])
    calibrated = np.isfinite(spl)
    semi_i = np.round(69.0 + 12.0 * np.log2(f0[calibrated] / 440.0)).astype(int)
    spl = spl[calibrated]

    bins: List[Dict] = []
    for n in np.unique(semi_i):
        m = semi_i == n
        if np.sum(m) < 5:
            continue
        spl_sel = spl[m]
        spl_sel = spl_sel[np.isfinite(spl_sel)]
        if spl_sel.size < 5:
            continue
        spl_sel = _mad_filtered(spl_sel)
        if spl_sel.size < 5:
            continue

        bins.append(
            {
                'semi': int(n),
                'f0_center_hz': float(440.0 * 2.0 ** ((n - 69) / 12.0)),
                'spl_min': float(np.nanpercentile(spl_sel, 5)),
                'spl_max': float(np.nanpercentile(spl_sel, 95)),
                'spl_mean': float(np.nanmean(spl_sel)),
                'count': int(spl_sel.size),
            }
        )

    return {
        'f0_min': float(low_f0),
        'f0_max': float(high_f0),
        'spl_min': float(np.nanpercentile(spl, 10)) if spl.size else None,
        'spl_max': float(np.nanpercentile(spl, 90)) if spl.size else None,
        'bins': bins,
        'envelope_kind': 'q05_q95',
        'interpretation': 'observed_task_induced_range_not_physiological_max',
    }


def _extract_anchor(rows: List[Dict], task_name: str, p: Params) -> Dict:
    """从单次录音的中间半段提取稳态锚点。MPT 传入获选的连续区间。"""
    selected = [r for r in rows if r['task'] == task_name]
    if not selected:
        return {'task': task_name, 'error': 'no_rows'}
    file_name = selected[0]['file']
    take = [r for r in selected if r['file'] == file_name]
    start, end = take[0]['time_s'], take[-1]['time_s']
    left, right = start + .25 * (end - start), end - .25 * (end - start)
    stable = [r for r in take if left <= r['time_s'] <= right and _is_voiced(r, p)]
    if len(stable) < 5:
        return {'task': task_name, 'file': file_name, 'error': 'insufficient_stable_frames',
                'n_frames': len(stable), 'coverage': {}, 'valid_frames': {}}

    def med(key):
        """仅对有效帧取中位数，无有效值时保留空值。"""
        vals = np.asarray([x.get(key, np.nan) for x in stable], dtype=float)
        vals = vals[np.isfinite(vals)]
        return float(np.nanmedian(vals)) if vals.size else None

    spl_vals = np.asarray([x.get('spl_db', np.nan) for x in stable], dtype=float)
    spl_vals = spl_vals[np.isfinite(spl_vals)]
    spl_mad = float(np.nanmedian(np.abs(spl_vals - np.nanmedian(spl_vals)))) if spl_vals.size else np.nan

    anchor = {
        'task': task_name,
        'file': file_name,
        'f0_hz': med('f0_hz'),
        'f0_mean': float(np.mean([r['f0_hz'] for r in stable])),
        'f1_hz': med('f1_hz'),
        'f2_hz': med('f2_hz'),
        'f3_hz': med('f3_hz'),
        'b1_hz': med('b1_hz'),
        'b2_hz': med('b2_hz'),
        'b3_hz': med('b3_hz'),
        'spl_db': med('spl_db'),
        'spl_mad_db': spl_mad if np.isfinite(spl_mad) else None,
        'n_frames': len(stable),
    }

    valid = {key.upper(): sum(np.isfinite(_safe_float(row.get(key + '_hz'))) for row in stable)
             for key in ('f1', 'f2', 'f3')}
    anchor['valid_frames'] = {key: int(count) for key, count in valid.items()}
    anchor['coverage'] = {key: round(float(count / len(stable)), 3) for key, count in valid.items()}
    for key, count in valid.items():
        if count < 5:
            anchor[key.lower() + '_hz'] = None
            anchor['b' + key[1] + '_hz'] = None
    # [CN] 检查锚点关键指标是否为 NaN，记录 WARNING 便于追踪共振峰分析的静默失败
    nan_keys = [k for k in ('f0_hz', 'f1_hz', 'f2_hz', 'f3_hz', 'spl_db') if not np.isfinite(_safe_float(anchor.get(k)))]
    if nan_keys:
        logger.warning('anchor_metrics_missing', {
            'missingMetricCount': len(nan_keys),
            'stableFrameCount': len(stable),
        })

    return anchor


QUALITY_FIELDS = ('jitter_local_percent', 'shimmer_local_percent', 'hnr_db')


def _quality_window(rows, p):
    """避开起止端及漏检，选取音高与相对强度足够稳定的时间窗。"""
    edge = min(5, len(rows) // 10)
    inner = rows[edge:len(rows) - edge] if edge else rows
    spans, span = [], []
    for row in inner:
        if _is_voiced(row, p) and np.isfinite(_safe_float(row.get('intensity_db_unreferenced'))):
            span.append(row)
        elif span:
            spans.append(span)
            span = []
    if span:
        spans.append(span)
    minimum = int(math.ceil(p.quality_min_s / p.time_step))
    maximum = int(round(p.quality_window_s / p.time_step))
    best_score, best = None, None
    for span in spans:
        if len(span) < minimum:
            continue
        for length in sorted({min(len(span), maximum), minimum}, reverse=True):
            last = len(span) - length
            for i in sorted(set(range(0, last + 1, 5)) | {last}):
                window = span[i:i + length]
                low, high = np.percentile([r['f0_hz'] for r in window], [10, 90])
                low_db, high_db = np.percentile([r['intensity_db_unreferenced'] for r in window], [10, 90])
                spread_st = 12 * np.log2(high / low)
                spread_db = high_db - low_db
                # QA bounds for measuring perturbation, not normative voice targets.
                if spread_st > 2 or spread_db > 6:
                    continue
                score = (-length, spread_st + spread_db / 3)
                if best_score is None or score < best_score:
                    best_score = score
                    best = (window[0]['time_s'] - p.time_step / 2, window[-1]['time_s'] + p.time_step / 2)
    return best


def _compute_sustained_quality_metrics(local_wav, rows, p):
    """仅在所选连续发声段内的稳态窗口估计周期扰动与谐噪比，同时保留缺值原因。"""
    quality = {'start_s': None, 'end_s': None, 'period_count': 0, 'missing_reasons': {}}
    result = dict.fromkeys(QUALITY_FIELDS)
    result['quality'] = quality
    window = _quality_window(rows, p)
    if not local_wav or window is None:
        reason = 'no_voiced_take' if not local_wav else 'no_stable_window'
        quality['missing_reasons'] = dict.fromkeys(QUALITY_FIELDS, reason)
        return result
    try:
        sound = parselmouth.Sound(local_wav)
        start, end = max(sound.xmin, window[0]), min(sound.xmax, window[1])
        quality.update(start_s=round(start, 4), end_s=round(end, 4))
        sound = sound.extract_part(from_time=start, to_time=end, preserve_times=False)
        if sound.n_channels > 1:
            sound = sound.convert_to_mono()
    except Exception as error:
        logger.warning('sustained_quality_window_failed', describe_error(error))
        quality['missing_reasons'] = dict.fromkeys(QUALITY_FIELDS, 'analysis_error')
        return result
    try:
        pulse = call(sound, 'To PointProcess (periodic, cc)', p.pitch_floor, p.pitch_top)
        shortest, longest = 0.8 / p.pitch_top, 1.25 / p.pitch_floor
        quality['period_count'] = int(call(pulse, 'Get number of periods', 0, 0, shortest, longest, 1.3))
        if quality['period_count'] >= 6:
            commands = (
                ('jitter_local_percent', pulse, 'Get jitter (local)', (1.3,)),
                ('shimmer_local_percent', [sound, pulse], 'Get shimmer (local)', (1.3, 1.6)),
            )
            for key, objects, command, factors in commands:
                try:
                    value = _safe_float(call(objects, command, 0, 0, shortest, longest, *factors))
                    if np.isfinite(value):
                        result[key] = round(value * 100, 2)
                except Exception as error:
                    quality['missing_reasons'][key] = 'analysis_error'
                    logger.warning('period_metric_failed', describe_error(error))
        else:
            quality['missing_reasons'].update(dict.fromkeys(QUALITY_FIELDS[:2], 'too_few_periods'))
    except Exception as error:
        logger.warning('pulse_measurement_failed', describe_error(error))
        quality['missing_reasons'].update(dict.fromkeys(QUALITY_FIELDS[:2], 'analysis_error'))
    try:
        harmonicity = sound.to_harmonicity_cc(p.time_step, p.pitch_floor, 0.1, 1.0)
        value = _safe_float(call(harmonicity, 'Get mean', 0, 0))
        if np.isfinite(value) and value > -200:
            result['hnr_db'] = round(value, 2)
    except Exception as error:
        logger.warning('harmonicity_measurement_failed', describe_error(error))
        quality['missing_reasons']['hnr_db'] = 'analysis_error'
    for key in QUALITY_FIELDS:
        if result[key] is None:
            quality['missing_reasons'].setdefault(key, 'not_measurable')
    return result


def _rows_to_csv(path: str, rows: List[Dict], params_json: str):
    """[CN] 输出帧级 CSV。"""
    fields = [
        'file', 'task', 'time_s', 'f0_hz', 'f0_accepted', 'voicing_prob',
        'f1_hz', 'f2_hz', 'f3_hz', 'b1_hz', 'b2_hz', 'b3_hz',
        'f1_raw_hz', 'f2_raw_hz', 'f3_raw_hz', 'formant_ceiling_hz', 'formant_window_s',
        'intensity_db_unreferenced', 'spl_db', 'calibration_offset_db', 'spl_kind', 'sr_hz', 'params_json', 'qc_flags'
    ]
    with open(path, 'w', encoding='utf-8-sig', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=fields)
        writer.writeheader()
        for r in rows:
            out = dict(r)
            out['params_json'] = params_json
            writer.writerow(out)


def _upload_bytes(s3_client, bucket: str, key: str, buf, content_type: str):
    """[CN] 上传内存缓冲到 S3。"""
    s3_client.upload_fileobj(buf, bucket, key, ExtraArgs={'ContentType': content_type})


def _upload_file(s3_client, bucket: str, key: str, local_path: str, content_type: str):
    """[CN] 上传本地文件到 S3。"""
    s3_client.upload_file(local_path, bucket, key, ExtraArgs={'ContentType': content_type})


def _build_legacy_formant_block(anchor: Dict) -> Dict:
    """
    [CN] 将 soft/loud 锚点映射为 legacy 的 formant 字段结构。

    说明：为保持 DynamoDB 结构与旧链路兼容，统一输出 F1/F2/F3、f0_mean、spl_dbA_est 与 reason 等键。
    error_details 只在分析失败时存在；旧处理程序和前端都以该键是否存在判断失败，
    因此成功结果不能保留空字符串占位。
    当锚点提取成功（无 error 键）但关键共振峰值为 NaN 时，标记 reason 为 FORMANT_NAN
    而非 SUCCESS，避免下游的静默失败。
    """
    explicit_error = anchor.get('error')
    # [CN] 确定 reason：优先使用显式错误；
    # 若无显式错误但 F1/F2 为 NaN，则标记为 FORMANT_NAN
    if explicit_error:
        reason = str(explicit_error)
    else:
        f1 = anchor.get('f1_hz')
        f2 = anchor.get('f2_hz')
        f1_nan = f1 is None or (isinstance(f1, float) and not np.isfinite(f1))
        f2_nan = f2 is None or (isinstance(f2, float) and not np.isfinite(f2))
        if f1_nan or f2_nan:
            reason = 'FORMANT_NAN'
            nan_detail = []
            if f1_nan:
                nan_detail.append('F1')
            if f2_nan:
                nan_detail.append('F2')
            logger.warning('formant_block_metrics_missing', {'missingMetricCount': len(nan_detail)})
        else:
            reason = 'SUCCESS'

    result = {
        'F1': anchor.get('f1_hz'),
        'B1': anchor.get('b1_hz'),
        'F2': anchor.get('f2_hz'),
        'B2': anchor.get('b2_hz'),
        'F3': anchor.get('f3_hz'),
        'B3': anchor.get('b3_hz'),
        'f0_mean': anchor.get('f0_mean'),
        'f0_median': anchor.get('f0_hz'),
        'coverage': anchor.get('coverage', {}),
        'valid_frames': anchor.get('valid_frames', {}),
        'spl_dbA_est': anchor.get('spl_db'),
        'source_file': anchor.get('file'),
        'reason': reason,
        'best_segment_time': None,
        'is_high_pitch': False,
    }
    if reason != 'SUCCESS':
        # [CN] 失败详情采用键存在语义，成功时必须彻底省略该键。
        result['error_details'] = explicit_error or 'F1/F2 NaN'
    return result


def _ensure_legacy_metrics_structure(metrics: Dict, soft_anchor: Dict, loud_anchor: Dict):
    """
    [CN] 补齐并规范 v2 的 legacy 结构，确保旧前端、事件写入和 PDF 读取路径不变。
    """
    sustained = metrics.setdefault('sustained', {})
    if not isinstance(sustained, dict):
        metrics['sustained'] = {}
        sustained = metrics['sustained']

    # 兼容：顶层 formants_low/high（保留旧键名）
    metrics['formants_low'] = _build_legacy_formant_block(soft_anchor)
    metrics['formants_high'] = _build_legacy_formant_block(loud_anchor)

    # 同步到 sustained 节点（旧展示代码从 sustained 读取）
    sustained['formants_low'] = dict(metrics['formants_low'])
    sustained['formants_high'] = dict(metrics['formants_high'])

    # 兼容状态字段
    reason_low = metrics['formants_low'].get('reason', '') or ''
    reason_high = metrics['formants_high'].get('reason', '') or ''

    sustained.setdefault('formants_sustained', sustained.get('formants_sustained', {}))
    sustained['formant_analysis_reason_low'] = '' if reason_low == 'SUCCESS' else str(reason_low)
    sustained['formant_analysis_reason_high'] = '' if reason_high == 'SUCCESS' else str(reason_high)

    sustained_formant_reason = ''
    if isinstance(sustained.get('formants_sustained'), dict):
        sustained_formant_reason = sustained['formants_sustained'].get('reason', '') or ''
    sustained['formant_analysis_reason_sustained'] = '' if sustained_formant_reason == 'SUCCESS' else str(sustained_formant_reason)

    sustained['formant_analysis_failed'] = bool(
        sustained['formant_analysis_reason_low']
        or sustained['formant_analysis_reason_high']
        or sustained['formant_analysis_reason_sustained']
    )

    # v2 语义字段（新字段，不影响旧链路）
    # [CN] 复用 legacy block 的 reason 逻辑，确保 FORMANT_NAN 检测一致
    soft_block = metrics['formants_low']
    loud_block = metrics['formants_high']
    metrics['formants_soft'] = {
        'f0_median': soft_anchor.get('f0_hz'),
        'coverage': soft_anchor.get('coverage', {}),
        'valid_frames': soft_anchor.get('valid_frames', {}),
        'F1': soft_anchor.get('f1_hz'),
        'B1': soft_anchor.get('b1_hz'),
        'F2': soft_anchor.get('f2_hz'),
        'B2': soft_anchor.get('b2_hz'),
        'F3': soft_anchor.get('f3_hz'),
        'B3': soft_anchor.get('b3_hz'),
        'f0_mean': soft_anchor.get('f0_mean'),
        'spl_dbA_est': soft_anchor.get('spl_db'),
        'source_file': soft_anchor.get('file'),
        'reason': soft_block.get('reason', 'SUCCESS'),
    }
    metrics['formants_loud'] = {
        'f0_median': loud_anchor.get('f0_hz'),
        'coverage': loud_anchor.get('coverage', {}),
        'valid_frames': loud_anchor.get('valid_frames', {}),
        'F1': loud_anchor.get('f1_hz'),
        'B1': loud_anchor.get('b1_hz'),
        'F2': loud_anchor.get('f2_hz'),
        'B2': loud_anchor.get('b2_hz'),
        'F3': loud_anchor.get('f3_hz'),
        'B3': loud_anchor.get('b3_hz'),
        'f0_mean': loud_anchor.get('f0_mean'),
        'spl_dbA_est': loud_anchor.get('spl_db'),
        'source_file': loud_anchor.get('file'),
        'reason': loud_block.get('reason', 'SUCCESS'),
    }


def perform_full_analysis_v2(
    session_id: str,
    audio_groups: Dict[str, List[str]],
    safe_download,
    artifact_prefix: str,
    bucket: str,
    s3_client,
    forms: Optional[dict] = None,
    userInfo: Optional[dict] = None,
) -> Tuple[Dict, Dict, str]:
    """
    [CN] 执行 v2 重构分析流程。

    :return: (metrics, charts, report_url)
    """
    p = Params()
    calib = Calibration(mode='relative', noise_spl_db=None)

    metrics: Dict = {'measurement_version': '2.1'}
    charts: Dict = {}
    debug_info_collection: Dict = {}
    local_by_file: Dict[str, str] = {}

    # 2) 构建 v2 帧级数据集
    all_rows: List[Dict] = []
    downloaded: List[Tuple[str, str]] = []  # (s3_key, local_path)
    for step_id, keys in audio_groups.items():
        for key in keys[:10]:
            if not key.endswith('.wav'):
                continue
            local_path = safe_download(key)
            if not local_path:
                continue
            downloaded.append((key, local_path))
            local_by_file[os.path.basename(local_path)] = local_path

    # 校准先找 noise
    noise_local = None
    for s3_key, local_path in downloaded:
        if _task_from_s3_key(s3_key) == 'noise':
            noise_local = local_path
            break

    if noise_local:
        noise_mean_db = _estimate_noise_intensity_db(noise_local, p)
        calib = _compute_calibration_offset(noise_mean_db, calib)

    metrics['spl_reference'] = 'recorded_background' if calib.spl_kind == 'relative' else 'uncalibrated'

    for s3_key, local_path in downloaded:
        task = _task_from_s3_key(s3_key)
        snd = parselmouth.Sound(local_path)
        file_id = os.path.basename(local_path)
        rows = _extract_frames(snd, p, calib, file_id, task)
        all_rows.extend(rows)

    for task, name, no_audio in (('read', 'reading', 'no_reading_audio'),
                                 ('free', 'spontaneous', 'no_spontaneous_audio')):
        paths = [path for key, path in downloaded if _task_from_s3_key(key) == task]
        if not paths:
            metrics[name] = {'error': no_audio}
            continue
        take = os.path.basename(paths[0])
        selected = [row for row in all_rows if row['task'] == task and row['file'] == take]
        metrics[name] = _speech_summary(selected, paths[0], p)

    sustained_rows, run, voiced_count = _sustained_take(all_rows, p)
    run_rows = sustained_rows[run[0]:run[1] + 1] if run is not None else []
    sustained_anchor = _extract_anchor(run_rows, 'vowel_mpt', p)
    take_name = sustained_rows[0]['file'] if sustained_rows else None
    sustained_local_path = local_by_file.get(take_name)
    if sustained_local_path:
        plot_frames = [{**r, 'f0_hz': r['f0_hz'] if _is_voiced(r, p) else None} for r in sustained_rows]
        ts_buf = create_time_series_chart(sustained_local_path, frames=plot_frames)
        if ts_buf:
            key = artifact_prefix + 'timeSeries.png'
            _upload_bytes(s3_client, bucket, key, ts_buf, 'image/png')
            charts['timeSeries'] = f's3://{bucket}/{key}'

    sustained_quality = _compute_sustained_quality_metrics(sustained_local_path, run_rows, p)
    sustained_formants = _build_legacy_formant_block(sustained_anchor)
    levels = [r['spl_db'] for r in run_rows if _is_voiced(r, p) and np.isfinite(r['spl_db'])]
    level = round(float(np.median(levels)), 2) if levels else None
    metrics['sustained'] = {
        **_pitch_summary(sustained_rows, p), **sustained_quality,
        'source_file': take_name,
        'mpt_s': round(_run_duration(sustained_rows, run, p), 2) if run is not None else None,
        'total_voiced_s': round(voiced_count * p.time_step, 2) if sustained_rows else None,
        'spl_db': level, 'spl_dbA_est': level,  # legacy alias; see metrics.spl_reference
        'formants_sustained': sustained_formants,
    }
    sustained_reason = sustained_formants.get('reason', '') or ''
    metrics['sustained']['formant_analysis_reason_sustained'] = '' if sustained_reason == 'SUCCESS' else str(sustained_reason)

    # 4) VRP + soft/loud anchors + formant-spl
    glide_rows = [r for r in all_rows if r.get('task') in ('glide_up', 'glide_down')]
    vrp = _compute_vrp(glide_rows, p)
    metrics['vrp'] = vrp

    soft_anchor = _extract_anchor(all_rows, 'soft_a', p)
    loud_anchor = _extract_anchor(all_rows, 'loud_a', p)
    anchors = {'soft_a': soft_anchor, 'loud_a': loud_anchor}

    # 统一补齐 legacy 结构，确保 DynamoDB / PDF / 前端兼容
    _ensure_legacy_metrics_structure(metrics, soft_anchor, loud_anchor)

    # 5) 图表
    if isinstance(vrp, dict) and 'error' not in vrp:
        if metrics['spl_reference'] == 'uncalibrated':
            vrp_buf = create_placeholder_chart('Observed voice range', 'No usable background level. F0 percentiles remain available.')
        else:
            accepted_glides = [r for r in glide_rows if _is_voiced(r, p)]
            vrp_buf = create_vrp_chart_v2(accepted_glides, vrp.get('bins', []), anchors)
        if vrp_buf:
            key = artifact_prefix + 'vrp.png'
            _upload_bytes(s3_client, bucket, key, vrp_buf, 'image/png')
            charts['vrp'] = f's3://{bucket}/{key}'

    # formant F1/F2 二维图仍输出，兼容 PDF 章节
    f_chart_buf = create_formant_chart(metrics['formants_low'], metrics['formants_high'], loudness_anchors=True)
    if f_chart_buf:
        key = artifact_prefix + 'formant.png'
        _upload_bytes(s3_client, bucket, key, f_chart_buf, 'image/png')
        charts['formant'] = f's3://{bucket}/{key}'

    exploratory_points = [r for r in all_rows if r['task'] in ('read', 'free') and _is_voiced(r, p)]
    stable_points = []
    for task, anchor in anchors.items():
        point = {key: _safe_float(anchor.get(key)) for key in ('f1_hz', 'f2_hz', 'f3_hz', 'spl_db')}
        stable_points.append({'task': task, **point})
    fs_buf = create_formant_spl_expanded_chart_v2(stable_points, exploratory_points)
    if fs_buf:
        key = artifact_prefix + 'formant_spl_spectrum.png'
        _upload_bytes(s3_client, bucket, key, fs_buf, 'image/png')
        charts['formant_spl_spectrum'] = f's3://{bucket}/{key}'
    else:
        ph = create_placeholder_chart('Formant-SPL (v2)', 'No valid data for expanded formant-SPL chart.')
        if ph:
            key = artifact_prefix + 'formant_spl_spectrum.png'
            _upload_bytes(s3_client, bucket, key, ph, 'image/png')
            charts['formant_spl_spectrum'] = f's3://{bucket}/{key}'

    # 6) 可重现输出 CSV / run_config
    run_cfg = {
        'timestamp_utc': datetime.now(timezone.utc).isoformat(),
        'measurement_version': metrics['measurement_version'],
        'f0_acceptance_field': 'f0_accepted',
        'spl_reference': metrics['spl_reference'],
        'params': asdict(p),
        'calibration': asdict(calib),
    }
    params_json = json.dumps(run_cfg, ensure_ascii=False, separators=(',', ':'))

    all_csv_local = f'/tmp/{session_id}.ALL.frames.csv'
    _rows_to_csv(all_csv_local, all_rows, params_json)

    run_cfg_local = f'/tmp/{session_id}.run_config.json'
    with open(run_cfg_local, 'w', encoding='utf-8') as f:
        json.dump(run_cfg, f, ensure_ascii=False, indent=2)

    all_csv_key = artifact_prefix + 'ALL.frames.csv'
    run_cfg_key = artifact_prefix + 'run_config.json'
    _upload_file(s3_client, bucket, all_csv_key, all_csv_local, 'text/csv')
    _upload_file(s3_client, bucket, run_cfg_key, run_cfg_local, 'application/json')

    metrics['reproducibility'] = {
        'all_frames_csv': f's3://{bucket}/{all_csv_key}',
        'run_config_json': f's3://{bucket}/{run_cfg_key}',
        'csv_fields': [
            'file', 'task', 'time_s', 'f0_hz', 'f0_accepted', 'voicing_prob',
            'f1_hz', 'f2_hz', 'f3_hz', 'b1_hz', 'b2_hz', 'b3_hz', 'spl_db',
            'f1_raw_hz', 'f2_raw_hz', 'f3_raw_hz', 'formant_ceiling_hz', 'formant_window_s',
            'intensity_db_unreferenced', 'calibration_offset_db', 'spl_kind', 'sr_hz', 'params_json', 'qc_flags'
        ],
    }

    # 7) 问卷
    if forms:
        processed_scores = {}
        rbh = forms.get('rbh')
        if rbh and isinstance(rbh, dict):
            processed_scores['RBH'] = {k: v for k, v in rbh.items() if v is not None}

        ovhs9 = forms.get('ovhs9')
        if ovhs9 and isinstance(ovhs9, list):
            valid_scores = [s for s in ovhs9 if isinstance(s, int)]
            if len(valid_scores) == 9:
                processed_scores['OVHS-9 Total'] = sum(valid_scores)

        tvqg = forms.get('tvqg')
        if tvqg and isinstance(tvqg, list):
            valid_scores = [s for s in tvqg if isinstance(s, int)]
            if len(valid_scores) == 12:
                total = sum(valid_scores)
                processed_scores['TVQ-G Total'] = total
                processed_scores['TVQ-G Percent'] = f"{total * 100 / 48:.0f}%"

        if processed_scores:
            metrics['questionnaires'] = processed_scores

    # 7) PDF
    report_key = f'voice-tests/{session_id}/report.pdf'
    pdf_buf = create_pdf_report(session_id, metrics, charts, debug_info=debug_info_collection, userInfo=userInfo)
    if pdf_buf:
        _upload_bytes(s3_client, bucket, report_key, pdf_buf, 'application/pdf')
    report_url = f's3://{bucket}/{report_key}'

    return metrics, charts, report_url
