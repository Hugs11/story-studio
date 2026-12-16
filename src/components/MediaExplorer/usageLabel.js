import { translateMedia as t } from '../../i18n/mediaPresentation.js';

export function mediaUsageLabel(item) {
  if (item.usageKnown === false) return '?';
  const usages = projectMediaUsages(item);
  if (!item.projectUsedCount || !usages.length) return t('media:explorer.usage.associate');
  const usage = usages[0];
  const field = usage.field === 'audio' && usage.source === 'story' ? t('workshop:assoc.field.recit')
    : usage.field === 'itemAudio' ? t('workshop:assoc.field.selection')
      : ['image', 'itemImage', 'rootImage'].includes(usage.field)
        ? t('media:usage.field.image') : t('media:usage.field.audio');
  const label = usage.nodePath ? usage.label : t('media:explorer.usage.named', { name: usage.label, field });
  return item.projectUsedCount > 1
    ? t('media:explorer.usage.more', { label, additional: item.projectUsedCount - 1 }) : label;
}

export function projectMediaUsages(item) {
  return (item.usages ?? []).filter(usage => !['XTTS', 'ComfyUI', 'Explorateur'].includes(usage.source));
}
