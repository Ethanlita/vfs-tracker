/** 空字符串表示全部，包含未记录来源的历史事件。 */
export const ALL_F0_FILTERS = Object.freeze({ material: '', task: '', algorithmVersion: '' });
export const F0_FILTER_FIELDS = [
  { key: 'material', label: '材料' },
  { key: 'task', label: '任务' },
  { key: 'algorithmVersion', label: '算法版本' },
];

const missing = 'unknown';
const labels = {
  material: { unspecified: '未指定材料', 'free-speech': '自由发言' },
  task: { quick: '快速基频测试', spontaneous: '自发语' },
};

/** 未知版本或新增材料直接显示记录中保存的名称。 */
export function f0OptionLabel(field, value) {
  if (value === missing) return '未知（未记录）';
  return Object.hasOwn(labels, field) && Object.hasOwn(labels[field], value) ? labels[field][value] : value;
}

function recorded(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : missing;
}

/** 仅从显式测量来源或可识别的历史自动记录提取各维度，不从音高、日期或备注推测版本。 */
export function f0MeasurementDimensions(event) {
  const details = event?.details || {};
  const measurement = details.f0Measurement;
  if (measurement && typeof measurement === 'object' && !Array.isArray(measurement)) {
    return {
      material: recorded(measurement.material),
      task: recorded(measurement.task),
      algorithmVersion: recorded(measurement.algorithmVersion),
    };
  }
  // 旧版在线报告把自发语均值复制到顶层。要求来源和原值同时吻合，算法版本仍未知。
  const f0 = details.fundamentalFrequency;
  if (event?.type === 'self_test' && details.appUsed === 'VFS Tracker Online Analysis' &&
      Number.isFinite(f0) && f0 > 0 && details.full_metrics?.spontaneous?.f0_mean === f0) {
    return { material: 'free-speech', task: 'spontaneous', algorithmVersion: missing };
  }
  // 旧版快测记录能确定任务，无法恢复实际说话材料和算法版本。
  const quick = event?.type === 'self_test' && details.appUsed === 'VFS Tracker Fast F0 Analysis Tool';
  return { material: missing, task: quick ? 'quick' : missing, algorithmVersion: missing };
}

export function hasF0Filters(filters) {
  return F0_FILTER_FIELDS.some(({ key }) => Boolean(filters[key]));
}

/** 各维度取交集；选择全部时原样返回事件，交给各图现有的排序与时间规则。 */
export function filterF0Events(events, filters) {
  if (!hasF0Filters(filters)) return events;
  return events.filter(event => {
    const dimensions = f0MeasurementDimensions(event);
    return F0_FILTER_FIELDS.every(({ key }) => !filters[key] || dimensions[key] === filters[key]);
  });
}

/** 从当前图可用的所有基频记录提取独立选项，允许用户选择交集为空的组合。 */
export function f0FilterOptions(events) {
  const values = { material: new Set(), task: new Set(), algorithmVersion: new Set() };
  for (const event of events) {
    const dimensions = f0MeasurementDimensions(event);
    for (const { key } of F0_FILTER_FIELDS) values[key].add(dimensions[key]);
  }
  return Object.fromEntries(F0_FILTER_FIELDS.map(({ key }) => [key, [...values[key]].sort()]));
}
