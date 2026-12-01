import React, { useMemo } from 'react';
import { ALL_F0_FILTERS, F0_FILTER_FIELDS, f0FilterOptions, f0OptionLabel, hasF0Filters } from '../utils/f0HistoryFilters.js';

/** 个人基频图共用的筛选控件。传入已具备该图所需基频数据的事件。 */
export default function F0HistoryFilters({ events, filters, onChange }) {
  const options = useMemo(() => f0FilterOptions(events), [events]);
  if (!events.length && !hasF0Filters(filters)) return null;
  return (
    <fieldset className="mb-4 flex min-w-0 flex-wrap items-end gap-3">
      <legend className="sr-only">基频记录筛选</legend>
      {F0_FILTER_FIELDS.map(({ key, label }) => (
        <label key={key} className="flex min-w-0 flex-col gap-1 text-sm font-medium text-gray-700">
          {label}
          <select aria-label={label} value={filters[key]} className="min-w-0 max-w-full rounded-md border border-gray-300 bg-white px-2 py-1.5"
            onChange={event => onChange({ ...filters, [key]: event.target.value })}>
            <option value="">全部</option>
            {options[key].map(value => <option key={value} value={value}>{f0OptionLabel(key, value)}</option>)}
          </select>
        </label>
      ))}
      {hasF0Filters(filters) && (
        <button type="button" className="px-2 py-1.5 text-sm font-medium text-pink-700" onClick={() => onChange(ALL_F0_FILTERS)}>
          清除基频筛选
        </button>
      )}
    </fieldset>
  );
}
