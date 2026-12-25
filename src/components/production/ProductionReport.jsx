import { translateProduction } from '../../i18n/productionPresentation.js';
import { useTranslation } from 'react-i18next';
import { presentUserMessage, rustMessageEnvelope } from '../../i18n/userMessage.js';
// Le rapport de production, peint **une seule fois** pour les deux éditeurs.
//
// Ce composant ne connaît pas la file de rendu : il reçoit le rapport
// normalisé par `store/production/productionReport.js` et le rend. Ce qui est
// propre à une chaîne — notamment le refus typé du graphe avec ses médias
// manquants — reste rendu par les composants existants, passés en enfants.
//
// Le rapport est commun, les diagnostics gardent leur
// sens. Les fondre dans une liste unique aurait forcé à leur faire dire la même
// chose, et ils ne disent pas la même chose.

import { useEffect, useRef } from 'react';

import { Button } from '../common/Button';
import { PRODUCTION_STATUS } from '../../store/production/productionReport.js';
import { GATE_OUTCOME } from '../../store/production/productionGates.js';
import { basename, dirname } from '../../utils/fileUtils';
import './ProductionReport.css';

// Le moteur termine le prétraitement (LOG_MS) avant de ranger les mêmes
// éléments dans l’archive (ASSET_READY). Ne jamais additionner les deux.
export function mediaProgress(logs) {
  let total = 0;
  let prepared = 0;
  let staged = 0;
  for (const line of logs) {
    const message = rustMessageEnvelope(line);
    switch (message?.code) {
      case 'GENERATION_ASSETS_PREPROCESS_START': {
        const requests = message.params?.requests;
        total = typeof requests === 'number' || typeof requests === 'string' ? Number(requests) : 0;
        prepared = staged = 0;
        break;
      }
      case 'GENERATION_LOG_MS': prepared++; break;
      case 'GENERATION_LOG_ASSET_READY': staged++; break;
      case 'GENERATION_ASSETS_PREPARED_SUMMARY': total = 0; break;
    }
  }
  const ready = Math.max(prepared, staged);
  return Number.isSafeInteger(total) && total > 0 && ready <= total ? { ready, total } : null;
}

export function resultFolder(path, fallback) {
  const parent = dirname(path);
  if (parent && !/^[a-z]:$/i.test(parent)) return parent;
  // Conserver le séparateur des racines / et C:\.
  return path?.match(/^(?:[a-z]:)?[\\/]/i)?.[0] || fallback;
}

function followLog(log) {
  if (log) log.scrollTop = log.scrollHeight;
}

// Les trois contrôles d'archive, et ce qu'ils ont répondu.
//
// Une porte qui **refuse** et une porte qui **observe** ne sont pas peintes
// pareil, et la distinction est écrite en toutes lettres. Elle importe dans les
// deux sens : « Aurait refusé » sur un pack qui existe doit se lire « votre pack
// est là, c'est le contrôle qui s'évalue », et « Refusée » doit se lire « il n'y
// a pas de pack ».
function ProductionGates({ gates, entries, showNotice = true }) {
  const { t } = useTranslation('production');
  if (gates.note) return <p className="production-report__note">{t(gates.note)}</p>;
  if (entries.length === 0) return null;

  return (
    <div className="production-report__gates">
      <p className="production-report__gates-title">
        {t('production:report.archiveChecks.title')}
        {entries.some(gate => !gate.blocking) ? <span className="production-report__gates-mode">{t('production:report.archiveChecks.observing')}</span> : null}
      </p>
      <ul className="production-report__gates-list">
        {entries.map(gate => (
          <li key={gate.gate} className={`production-report__gate is-${gate.outcome}`}>
            <span className="production-report__gate-name">{gate.label}</span>
            <span className={`production-report__gate-verdict is-${gate.outcome}`}>
              {gate.outcomeLabel}
            </span>
            {gate.note ? <span className="production-report__gate-note">{gate.note}</span> : null}
            {gate.reasons.length > 0 ? (
              <ul className="production-report__gate-reasons">
                {gate.reasons.map((reason, index) => (
                  <li key={`${reason.code}-${reason.path}-${index}`}>
                    <code>{reason.code}</code> <span className="production-report__gate-path">{reason.path}</span>
                    {reason.message ? ` — ${reason.message}` : ''}
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
      {/* La production a eu lieu. Le dire sous la liste, et pas seulement dans
          un libellé de verdict, évite de faire lire un refus là où il n'y en a
          pas eu. */}
      {showNotice && gates.notice ? <p className="production-report__note">{t(gates.notice)}</p> : null}
    </div>
  );
}

function warningMessage(warning) {
  return presentUserMessage(warning).message;
}

function warningDetails(warning) {
  if (
    ['AUDIO_MONO_FOLDED', 'AUDIO_MONO_VANISHES', 'AUDIO_MONO_DROPOUTS', 'AUDIO_MONO_CANCELLATION'].includes(warning?.code)
    || warning?.code === 'AUDIO_SILENT_KEPT'
    || warning?.code === 'AUDIO_LEVEL_UNMEASURED_KEPT'
    || warning?.code === 'AUDIO_INCLUDED_PACK_CONVERTED'
  ) return '';
  const measurements = [
    Number.isFinite(warning?.initialIntegratedLufs)
      ? translateProduction('production:report.measurement.initial', { value: warning.initialIntegratedLufs.toFixed(1) })
      : null,
    Number.isFinite(warning?.finalIntegratedLufs)
      ? translateProduction('production:report.measurement.final', { value: warning.finalIntegratedLufs.toFixed(1) })
      : null,
    Number.isFinite(warning?.gainDb)
      ? translateProduction('production:report.measurement.gain', { value: `${warning.gainDb >= 0 ? '+' : ''}${warning.gainDb.toFixed(1)}` })
      : null,
    Number.isFinite(warning?.expectedLimitingDb) && warning.expectedLimitingDb > 0
      ? translateProduction('production:report.measurement.limiting', { value: warning.expectedLimitingDb.toFixed(1) })
      : null,
  ].filter(Boolean);
  return measurements.join(' · ');
}

function ProductionWarnings({ warnings }) {
  const { t } = useTranslation('production');
  if (warnings.length === 0) return null;
  return (
    <div className="production-report__warnings" role="status">
      <p className="production-report__warnings-title">
        {t('production:report.warnings.count', { count: warnings.length })}
      </p>
      {[...warnings].sort((a, b) => Number(b?.code?.startsWith('AUDIO_MONO_')) - Number(a?.code?.startsWith('AUDIO_MONO_'))).map((warning, index) => (
        <p className="production-report__warning" key={`${warning?.code ?? 'warning'}-${warning?.role ?? index}`}>
          <span>{warningMessage(warning)}</span>
          {warningDetails(warning) ? <small>{warningDetails(warning)}</small> : null}
        </p>
      ))}
      <p className="production-report__warning-advice">
        {t('production:report.warnings.advice')}
      </p>
    </div>
  );
}

export function ProductionReport({
  report,
  onCancel = null,
  children = null,
  media = null,
  copyLogs = null,
  // L'en-tête est parfois déjà porté par l'hôte (la carte d'un travail de la
  // file de rendu en a un). Le rapport ne le redouble pas.
  showHeading = true,
}) {
  const { t } = useTranslation('production');
  // Le journal suit sa dernière ligne. Sans cela, l'auteur d'un gros pack voit
  // le début d'un travail qui avance : le suivi est la seule chose que la
  // progression apporte, et il est perdu dès la première page.
  const logRef = useRef(null);
  const lineCount = report?.progress.count ?? 0;
  useEffect(() => followLog(logRef.current), [lineCount]);

  if (!report) return null;

  const { status, progress, cancel, result, problem, gates } = report;
  const hasProgress = lineCount > 0;
  const refused = gates.entries.filter(gate => gate.outcome === GATE_OUTCOME.WOULD_REFUSE);
  const checks = gates.entries.filter(gate => gate.outcome !== GATE_OUTCOME.WOULD_REFUSE);
  const observingRefusal = refused.some(gate => !gate.blocking);
  const folder = resultFolder(result?.zipPath, result?.outputFolder);
  const running = status === PRODUCTION_STATUS.RUNNING;
  const failed = status === PRODUCTION_STATUS.FAILED;

  return (
    <section className={`production-report is-${status}`} aria-label={t('production:report.section.label')}>
      {showHeading ? (
        <p className="production-report__status" role="status" aria-live="polite">
          <span className={`production-report__badge is-${status}`}>{report.statusLabel}</span>
          {cancel.requested ? <span className="production-report__hint">{t('production:report.cancel.requested')}</span> : null}
        </p>
      ) : null}

      {running && (
        <div className="production-report__progress">
          <span role="status">{t('production:report.preparing')}</span>
          <div className="production-report__bar" role="progressbar"
            aria-label={t('production:report.preparing')}
            aria-valuenow={media?.ready} aria-valuemax={media?.total}>
            <span style={media ? { width: (100 * media.ready / media.total) + '%' } : undefined} />
          </div>
          {media && <span>{t('production:report.readyCount', media)}</span>}
        </div>
      )}

      {cancel.available && onCancel ? (
        <div className="production-report__actions">
          <Button size="sm" onClick={onCancel} disabled={cancel.requested}>
            {t('production:report.cancel.action')}
          </Button>
        </div>
      ) : null}

      {result && (
        <div className="production-report__result">
          <strong role="status">{t('production:report.ready')}</strong>
          {result.zipPath && <span className="rq-result-path" title={result.zipPath}>{basename(result.zipPath)}</span>}
          {folder && <p className="production-report__path" title={folder}>{folder}</p>}
          <p className="production-report__note">{t('production:report.sendHint')}</p>
        </div>
      )}

      {failed && (
        <div className="production-report__problem" role="alert">
          <p className="production-report__problem-title">{problem?.title || report.statusLabel}</p>
          {problem?.message && <p className="production-report__problem-message">{problem.message}</p>}
          <p className="production-report__note">{t('production:report.retry')}</p>
        </div>
      )}
      {status === PRODUCTION_STATUS.CANCELLED && !showHeading && (
        <p className="production-report__note" role="status">{report.statusLabel}</p>
      )}
      {children}
      {result && <ProductionWarnings warnings={result.warnings ?? []} />}
      {refused.length > 0 && <ProductionGates gates={gates} entries={refused} showNotice={observingRefusal} />}

      {status === PRODUCTION_STATUS.IDLE && !hasProgress && (
        <p className="production-report__note">{t('production:report.idle.note')}</p>
      )}

      {(hasProgress || result || failed || running || checks.length > 0) && (
        <details className="production-report__technical" onToggle={event => {
          if (event.currentTarget.open) followLog(logRef.current);
        }}>
          <summary>{t('production:report.technical')}</summary>
          {hasProgress ? (
            <div className="production-report__progress">
              <p className="production-report__count">
                {t('production:report.progress.count', { count: progress.count })}
              </p>
              <pre ref={logRef} className="production-report__log" aria-label={t('production:report.log.label')}>
                {progress.lines.join('\n')}
              </pre>
              {progress.note ? <p className="production-report__note">{progress.note}</p> : null}
            </div>
          ) : null}
          {copyLogs}
          {(result || checks.length > 0) && (
            <ProductionGates gates={gates} entries={checks} showNotice={!observingRefusal} />
          )}
        </details>
      )}
    </section>
  );
}
