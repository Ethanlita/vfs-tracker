import React from 'react';
import { formatMetricNumber } from '../events/utils/formatters';

const reasons = {
  no_voiced_take: '没有可用的有声录音',
  no_stable_window: '未找到稳定元音片段',
  too_few_periods: '有效周期不足',
  not_measurable: '本段无法可靠测量',
  analysis_error: '本项计算失败',
};

function number(value, digits = 1) {
  return formatMetricNumber(value, digits) ?? '无数据';
}

function SpeechStatistics({ metrics }) {
  const tasks = [['持续元音', metrics.sustained], ['朗读', metrics.reading], ['自由说话', metrics.spontaneous]];
  return <section>
    <h4 className="font-semibold mb-2">各任务基频（Hz）</h4>
    <div className="overflow-x-auto"><table className="w-full text-sm text-left">
      <thead><tr>{['任务', '算术均值', '标准差', 'P5', 'P10', '中位数', 'P90', 'P95', '有声 / 候选帧'].map(label => <th scope="col" className="p-2 whitespace-nowrap" key={label}>{label}</th>)}</tr></thead>
      <tbody>{tasks.map(([label, task]) => <tr key={label} className="border-t">
        <th scope="row" className="p-2 whitespace-nowrap">{label}</th>
        {[task?.f0_mean, task?.f0_sd, task?.f0_stats?.p05, task?.f0_stats?.p10, task?.f0_stats?.median, task?.f0_stats?.p90, task?.f0_stats?.p95].map((value, i) => <td key={i} className="p-2">{number(value)}</td>)}
        <td className="p-2">{number(task?.voiced_frame_count, 0)} / {number(task?.eligible_frame_count, 0)}</td>
      </tr>)}</tbody>
    </table></div>
  </section>;
}

function Row({ name, children }) {
  return <div className="flex flex-wrap justify-between gap-x-3 border-b py-1">
    <dt>{name}</dt><dd className="font-medium">{children}</dd>
  </div>;
}

export default function AcousticMeasurements({ metrics }) {
  const { sustained, vrp } = metrics;
  const quality = sustained?.quality || {};
  const hasBackground = metrics.spl_reference === 'recorded_background';
  const formants = [
    ['舒适音量 /a/', sustained?.formants_sustained],
    ['低音量 /a/', sustained?.formants_low ?? metrics.formants_soft],
    ['高音量 /a/', sustained?.formants_high ?? metrics.formants_loud],
  ];
  return <div className="space-y-5 text-gray-800 dark:text-gray-200">
    <SpeechStatistics metrics={metrics} />
    <section>
      <h4 className="font-semibold">持续元音</h4>
      <dl>
        <Row name="最长连续发声（秒）">{number(sustained?.mpt_s, 2)}</Row>
        <Row name="累计有声时长（秒）">{number(sustained?.total_voiced_s, 2)}</Row>
        {[
          ['jitter_local_percent', 'Jitter（局部，%）'],
          ['shimmer_local_percent', 'Shimmer（局部，%）'],
          ['hnr_db', 'HNR（dB）'],
        ].map(([key, label]) => {
          const reason = quality.missing_reasons?.[key];
          const value = sustained?.[key];
          return <Row key={key} name={label}>{number(value, 2)}{value == null && reason && ' · ' + (reasons[reason] || reason)}</Row>;
        })}
        <Row name="稳态元音分析区间（秒）">{number(quality.start_s, 2)} – {number(quality.end_s, 2)}</Row>
        <Row name="有效周期数">{number(quality.period_count, 0)}</Row>
        <Row name="相对录制背景的声级（dB）">{hasBackground ? number(sustained?.spl_db) : '缺少背景参照'}</Row>
      </dl>
    </section>
    <section>
      <h4 className="font-semibold">朗读与自由说话</h4>
      <dl>{[['朗读', metrics.reading], ['自由说话', metrics.spontaneous]].map(([label, task]) =>
        <React.Fragment key={label}>
          <Row name={label + '时长（秒）'}>{number(task?.duration_s, 2)}</Row>
          <Row name={label + '有声帧占比（%）'}>{number(task?.voiced_ratio == null ? null : task.voiced_ratio * 100)}</Row>
          <Row name={label + '停顿次数'}>{number(task?.pause_count, 0)}</Row>
        </React.Fragment>)}</dl>
    </section>
    <section>
      <h4 className="font-semibold">本次滑音的观测范围</h4>
      <dl>
        <Row name="基频 P10 – P90（Hz）">{number(vrp?.f0_min)} – {number(vrp?.f0_max)}</Row>
        <Row name="相对背景声级 P10 – P90（dB）">{hasBackground ? number(vrp?.spl_min) + ' – ' + number(vrp?.spl_max) : '缺少背景参照'}</Row>
      </dl>
    </section>
    <section>
      <h4 className="font-semibold mb-2">共振峰及有效帧覆盖率</h4>
      <div className="overflow-x-auto"><table className="w-full text-left text-sm">
        <thead><tr>{['元音任务', 'F1（Hz）', 'F2（Hz）', 'F3（Hz）'].map(label => <th key={label} scope="col" className="p-2">{label}</th>)}</tr></thead>
        <tbody>{formants.map(([label, block]) => <tr key={label} className="border-t">
          <th scope="row" className="p-2">{label}</th>
          {['F1', 'F2', 'F3'].map(key => <td key={key} className="p-2">
            {number(block?.[key], 0)}
            {block?.coverage?.[key] != null && <span className="block text-xs">覆盖 {number(block.coverage[key] * 100, 0)}%{block.valid_frames?.[key] != null && ' · ' + number(block.valid_frames[key], 0) + ' 帧'}</span>}
          </td>)}
        </tr>)}</tbody>
      </table></div>
    </section>
  </div>;
}
