import { useMemo, useState } from 'react';
import { translateImport as t } from '../../i18n/importPresentation.js';
import { findProjectSubscription, normalizeSubscriptionUrl } from '../../store/mediaSubscriptionSource.js';
import { Select } from '../common/Select.jsx';
import './ImportDestination.css';

function menuOptions(index, root, unnamed) {
  if (!index?.menuEntries.length) return [];
  const counts = new Map([[root, 1]]);
  const options = [{ value: null, label: root }];
  for (const { id } of index.menuEntries) {
    const path = index.pathById.get(id).map(entry => entry.name?.trim() || unnamed).join(' › ');
    // Deux dossiers frères peuvent eux aussi porter le même nom.
    let number = counts.get(path) ?? 1;
    let label = path;
    while (counts.has(label)) label = `${path} (${++number})`;
    counts.set(label, 1);
    counts.set(path, number);
    options.push({ value: id, label });
  }
  return options;
}

export function useImportDestination(source, url, index, defaultMenuId = null) {
  const root = t('common:status.root.fallback');
  const unnamed = t('import:media.destination.unnamed');
  const options = useMemo(() => menuOptions(index, root, unnamed), [index, root, unnamed]);
  const [choice, setChoice] = useState(null);
  if (!options.length || !url) return { field: null, options: {} };

  const key = normalizeSubscriptionUrl(url);
  const preferred = choice?.key === key ? choice.value : findProjectSubscription(source, url)?.targetMenuId;
  const targetMenuId = preferred === null || index.entryById.get(preferred)?.type === 'menu'
    ? preferred : defaultMenuId;
  const label = t('import:media.destination.label');
  return {
    options: { targetMenuId },
    field: (
      <label className="import-destination">
        {label}
        <Select
          aria-label={label}
          title={options.find(option => option.value === targetMenuId)?.label}
          options={options}
          value={targetMenuId}
          onChange={value => setChoice({ key, value })}
          wrapLabels
        />
      </label>
    ),
  };
}
