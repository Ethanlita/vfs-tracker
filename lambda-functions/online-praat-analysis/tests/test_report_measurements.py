"""报告必须使用帧级时间与同一信号口径，缺失测量保留原因。"""
import os
import sys

import numpy as np

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))


def test_time_series_uses_supplied_frames_and_keeps_unvoiced_gaps(monkeypatch):
    """曲线直接绘制报告所用 F0，无声间隔不能被连为有声。"""
    from matplotlib.axes import Axes
    import artifacts

    plotted = []
    original = Axes.plot

    def record(self, x, y, *args, **kwargs):
        if kwargs.get('label') == 'Fundamental Frequency (F0)':
            plotted.append((list(x), list(y)))
        return original(self, x, y, *args, **kwargs)

    monkeypatch.setattr(Axes, 'plot', record)
    monkeypatch.setattr(artifacts.librosa, 'load', lambda *_a, **_k: (np.zeros(1000), 1000))
    frames = [{'time_s': t, 'f0_hz': f} for t, f in [(0.11, 110), (0.12, None), (0.13, 700)]]
    image = artifacts.create_time_series_chart('unused.wav', frames=frames)
    assert image.getvalue().startswith(b'\x89PNG')
    assert len(plotted) == 1
    np.testing.assert_allclose(plotted[0][0], [0.11, 0.12, 0.13])
    np.testing.assert_allclose(plotted[0][1], [110, np.nan, 700], equal_nan=True)


def test_pdf_prints_versioned_mean_percentiles_and_quality_reason(monkeypatch):
    """真实 PDF 排版同时保留不可测量原因并去掉旧版绝对声压标签。"""
    import artifacts

    paragraph = artifacts.Paragraph
    labels = []

    def capture(text, *args, **kwargs):
        result = paragraph(text, *args, **kwargs)
        labels.append(result.getPlainText())
        return result

    monkeypatch.setattr(artifacts, 'Paragraph', capture)
    monkeypatch.setattr(artifacts.boto3, 'client', lambda *_args, **_kwargs: None)
    metrics = {
        'measurement_version': '2.1',
        'spl_reference': 'uncalibrated',
        'sustained': {
            'mpt_s': 2.5, 'total_voiced_s': 5.5, 'f0_mean': 211,
            'f0_stats': {'median': 200, 'p05': 190, 'p95': 220},
            'jitter_local_percent': None, 'shimmer_local_percent': 0,
            'spl_dbA_est': None, 'spl_db': None,
            'quality': {'missing_reasons': {'jitter_local_percent': 'too_few_periods'}},
        },
        'formants_low': {'F1': 480, 'coverage': {'F1': 0.75}, 'valid_frames': {'F1': 30}},
    }
    pdf = artifacts.create_pdf_report('test-versioned-metrics', metrics, {})
    assert pdf is not None and pdf.getvalue().startswith(b'%PDF')
    content = '\n'.join(labels)
    for text in ['Longest continuous phonation', 'Accumulated voiced time', 'P95', 'Too few periods',
                 'Background reference unavailable', 'Soft vowel', '75% (30)']:
        assert text in content
    assert 'dB(A)' not in content
