import { useTranslation } from 'react-i18next';
import { presentUserMessage } from '../../i18n/userMessage.js';

export function TechnicalDetail({ value }) {
  const { t } = useTranslation();
  return value ? <details>
    <summary>{t('common:error.technicalDetails.summary')}</summary>
    <pre>{value}</pre>
  </details> : null;
}

export function FailureCause({ error }) {
  const { t, i18n } = useTranslation();
  if (!error) return null;
  const cause = presentUserMessage(error, { t, language: i18n.resolvedLanguage, allowLegacyFrench: false });
  return <>
    {!cause.fallback && cause.message !== cause.technicalDetail && cause.message}
    <TechnicalDetail value={cause.technicalDetail} />
  </>;
}

export function UserMessage({ value }) {
  const { t, i18n } = useTranslation();
  const presented = presentUserMessage(value, { t, language: i18n.resolvedLanguage ?? 'fr' });
  return <>
    {presented.message}
    {presented.fallback && presented.technicalDetail && <details>
      <summary>{t('common:error.technicalDetails.summary')}</summary>
      <pre>{presented.technicalDetail}</pre>
    </details>}
  </>;
}
