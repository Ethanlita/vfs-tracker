"""Measurement v2.1 regression tests for published values and frame-level invariants."""
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))
import analysis_refactor_v2 as pipeline


def rows(pitches, name='test.wav', task='vowel_mpt'):
    """构造时间步长 10 毫秒的合成测量帧。"""
    return [
        {'file': name, 'task': task, 'time_s': (i + .5) * .01, 'f0_hz': f0,
         'voicing_prob': .95 if np.isfinite(f0) else 0.0,
         'intensity_db_unreferenced': 62.0, 'spl_db': np.nan, 'qc_flags': '',
         'f1_hz': 550.0, 'f2_hz': 1500.0, 'f3_hz': 3000.0,
         'b1_hz': 75.0, 'b2_hz': 100.0, 'b3_hz': 150.0}
        for i, f0 in enumerate(pitches)
    ]


def test_f0_statistics_use_the_exported_track_and_gate(monkeypatch):
    r = rows([100., 100., 400., 700., np.nan])
    r[3]['voicing_prob'] = .2
    monkeypatch.setattr(pipeline.librosa, 'load', lambda *a, **kw: (np.ones(80), 40))
    monkeypatch.setattr(pipeline.librosa.effects, 'split', lambda *a, **kw: [(0, 20), (40, 80)])
    s = pipeline._speech_summary(r, 'no-second-pitch-analysis.wav', pipeline.Params())
    assert s['f0_mean'] == 200 and s['f0_stats']['median'] == 100
    assert s['f0_stats']['p05'] == 100 and s['f0_stats']['p95'] == 370
    assert (s['eligible_frame_count'], s['voiced_frame_count'], s['voiced_ratio']) == (5, 3, .6)
    assert (s['duration_s'], s['pause_count']) == (2, 1)
    empty = pipeline._pitch_summary(rows([np.nan]), pipeline.Params())
    assert empty['f0_mean'] is None and all(x is None for x in empty['f0_stats'].values())


def test_formant_outlier_isolation_reacquisition_after_shift_and_gap():
    track = rows([180.] * 13)
    track[1]['f1_hz'] = 1000.  # isolated +450 Hz
    for i in (4, 5, 6, 7):
        track[i].update(f1_hz=920., f2_hz=2150.)
    track[8]['f0_hz'] = np.nan
    # First sample after the gap is an isolated, unsupported peak.
    track[9].update(f1_hz=920., f2_hz=2150.)
    for i in (10, 11, 12):
        track[i].update(f1_hz=400., f2_hz=1100.)
    pipeline._filter_formant_tracks(track, pipeline.Params())
    assert np.isnan(track[1]['f1_hz']) and np.isnan(track[1]['b1_hz'])
    assert track[1]['f2_hz'] == 1500
    assert all(track[i]['f1_hz'] == 920 and track[i]['f2_hz'] == 2150 for i in (4, 5, 6, 7))
    assert np.isnan(track[8]['f1_hz']) and np.isnan(track[9]['f1_hz'])
    assert track[10]['f1_hz'] == 400 and track[12]['f2_hz'] == 1100


def test_missing_strength_and_a_single_false_positive_do_not_support_pulse_quality():
    p = pipeline.Params()
    r = rows([150.] * 100)
    for row in r:
        row['voicing_prob'] = np.nan
    assert pipeline._sustained_take(r, p) == ([], None, 0)
    r[30]['voicing_prob'] = .9
    take, run, count = pipeline._sustained_take(r, p)
    assert count == 1
    result = pipeline._compute_sustained_quality_metrics('unused.wav', take[run[0]:run[1]+1], p)
    assert result['quality']['missing_reasons']['jitter_local_percent'] == 'no_stable_window'


def test_anchor_coverage_is_per_formant():
    r = rows([180.] * 30)
    for row in r:
        row['f2_hz'] = np.nan
    a = pipeline._extract_anchor(r, 'vowel_mpt', pipeline.Params())
    assert a['coverage'] == {'F1': 1., 'F2': 0., 'F3': 1.}
    assert a['valid_frames']['F1'] == a['n_frames'] and a['f2_hz'] is None
    assert pipeline._build_legacy_formant_block(a)['reason'] == 'FORMANT_NAN'


def test_mpt_uses_single_longest_run_and_selects_its_take():
    p = pipeline.Params()
    split = rows([180.] * 300 + [np.nan] * 100 + [180.] * 200, 'split.wav')
    take, run, count = pipeline._sustained_take(split, p)
    assert pipeline._run_duration(take, run, p) == pytest.approx(3)
    assert count * p.time_step == pytest.approx(5)
    continuous = rows([180.] * 200 + [np.nan] * 3 + [180.] * 197, 'continuous.wav')
    take, run, count = pipeline._sustained_take(split + continuous, p)
    assert take[0]['file'] == 'continuous.wav'
    assert pipeline._run_duration(take, run, p) == pytest.approx(4)
    assert count * p.time_step == pytest.approx(3.97)
    assert pipeline._sustained_take(rows([np.nan] * 10), p) == ([], None, 0)


@pytest.mark.parametrize('name,track,reason', [
    (None, [], 'no_voiced_take'),
    ('unused.wav', rows([180.] * 20), 'no_stable_window'),
    ('unused.wav', rows([120., 300.] * 45), 'no_stable_window'),
])
def test_quality_unmeasurable_is_null(name, track, reason):
    result = pipeline._compute_sustained_quality_metrics(name, track, pipeline.Params())
    assert all(result[key] is None for key in pipeline.QUALITY_FIELDS)
    assert result['quality']['missing_reasons'] == dict.fromkeys(pipeline.QUALITY_FIELDS, reason)


def test_uncalibrated_range_keeps_pitch_and_never_returns_sound_pressure():
    r = rows([180.] * 10)
    assert pipeline._compute_calibration_offset(np.nan, pipeline.Calibration()).spl_kind == 'uncalibrated'
    calibrated = pipeline._compute_calibration_offset(38., pipeline.Calibration())
    assert calibrated.spl_kind == 'relative' and calibrated.calibration_offset_db == -38.
    vrp = pipeline._compute_vrp(r)
    assert vrp['f0_min'] == vrp['f0_max'] == 180
    assert vrp['spl_min'] is vrp['spl_max'] is None and vrp['bins'] == []


def test_praat_signal_reaches_single_frame_pipeline_and_pulse_analysis(tmp_path):
    p = pipeline.Params()
    sr = 16000
    times = np.arange(2 * sr) / sr
    wave = sum(.2 / n * np.sin(2 * np.pi * 180 * n * times) for n in range(1, 6))
    snd = pipeline.parselmouth.Sound(wave, sr)
    wav = tmp_path / 'tone.wav'
    snd.save(str(wav), 'WAV')
    track = pipeline._extract_frames(snd, p, pipeline.Calibration(), wav.name, 'vowel_mpt')
    assert np.isnan(track[len(track) // 2]['spl_db'])
    assert all('f1_raw_hz' in row and 'formant_ceiling_hz' in row for row in track)
    assert sum(row['f0_accepted'] for row in track) == pipeline._pitch_summary(track, p)['voiced_frame_count']
    assert pipeline._pitch_summary(track, p)['f0_mean'] == pytest.approx(180, abs=1)
    result = pipeline._compute_sustained_quality_metrics(str(wav), track, p)
    assert result['quality']['period_count'] >= 6 and result['quality']['missing_reasons'] == {}
    assert result['quality']['end_s'] - result['quality']['start_s'] <= p.quality_window_s + .001
    assert 0 <= result['jitter_local_percent'] < 1
    assert result['shimmer_local_percent'] is not None and result['hnr_db'] is not None


def test_anchor_keeps_mean_and_median_separate_in_all_public_views():
    r = rows([100.] * 30)
    r[14]['f0_hz'] = 400.
    anchor = pipeline._extract_anchor(r, 'vowel_mpt', pipeline.Params())
    metrics = {}
    pipeline._ensure_legacy_metrics_structure(metrics, anchor, anchor)
    for key in ('formants_low', 'formants_high', 'formants_soft', 'formants_loud'):
        assert metrics[key]['f0_mean'] > 100
        assert metrics[key]['f0_mean'] == pytest.approx(100 + 300 / anchor['n_frames'])
        assert metrics[key]['f0_median'] == 100


def test_digitally_silent_reference_cannot_calibrate_the_microphone(tmp_path):
    p = pipeline.Params()
    wav = tmp_path / 'muted.wav'
    pipeline.parselmouth.Sound(np.zeros(16000), 16000).save(str(wav), 'WAV')
    background = pipeline._estimate_noise_intensity_db(str(wav), p)
    assert np.isnan(background)
    assert pipeline._compute_calibration_offset(background, pipeline.Calibration()).spl_kind == 'uncalibrated'
