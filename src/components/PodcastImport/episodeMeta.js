import { translateImport as t } from '../../i18n/importPresentation.js';
import { getIntlLocale } from '../../i18n/language.js';

function formatDuration(value) {
  const text = String(value ?? '').trim();
  if (/^\d+(?::[0-5]?\d){1,2}$/.test(text)) return text;
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) return '';
  const seconds = Number(text);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const pad = (n) => String(n).padStart(2, '0');
  const prefix = hours ? `${hours}:${pad(minutes)}` : minutes;
  return `${prefix}:${pad(seconds % 60)}`;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return t('import:bundle.size.megabytes', { size: mb.toFixed(mb >= 10 ? 0 : 1) });
  return t('import:bundle.size.kilobytes', { size: Math.max(1, Math.round(bytes / 1024)) });
}

function formatDate(pubDate) {
  if (!pubDate) return '';
  const date = new Date(pubDate);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(getIntlLocale(), { year: 'numeric', month: 'short', day: 'numeric' });
}

export function episodeMeta(ep) {
  return [formatDate(ep.pubDate), formatDuration(ep.duration), formatBytes(ep.sizeBytes)]
    .map((value) => (value || '').trim())
    .filter(Boolean)
    .join(' · ');
}
