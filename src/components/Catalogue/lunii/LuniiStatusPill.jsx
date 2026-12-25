import { useEffect, useState } from 'react';
import { ContentDialog } from '../../common/ContentDialog.jsx';
import { Button } from '../../common/Button.jsx';
import { LuniiIcon } from '../../icons/LuniiIcon.jsx';
import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';
import { luniiStatus } from '../../../store/catalogue/luniiStatus.js';
import './LuniiStatusPill.css';
import { Tooltip } from '../../common/Tooltip.jsx';

/** Shared status: the catalogue toggles its panel, editors open it. */
export function LuniiStatusPill({ lunii, onOpenCatalogue, hideAbsent = false, onMount, editor = false }) {
  const { t } = useCatalogueTranslation();
  const [helpOpen, setHelpOpen] = useState(false);
  const offerHelp = !editor && lunii?.luniiDevices.length === 0;
  useEffect(() => { if (!offerHelp) setHelpOpen(false); }, [offerHelp]);
  if (!lunii) return null;
  const status = luniiStatus(lunii.luniiDevices, lunii.activeLuniiId);
  if (hideAbsent && status.kind === 'none') return null;
  const connected = lunii.luniiDevices.filter(d => !['disconnected', 'ejected'].includes(d.state));
  const device = connected.find(d => d.id === lunii.activeLuniiId) ?? connected[0];
  const expanded = status.hasPanel && !lunii.luniiPanelCollapsed;
  const who = status.count > 1 ? t('catalogue:lunii.status.many', { number: status.count }) : status.name || t('catalogue:lunii.name');
  const label = status.kind === 'opening' ? (device.mounting ? t('catalogue:lunii.status.mounting') : t('catalogue:lunii.openingTitle')) : status.kind === 'mount' ? t('catalogue:lunii.status.mount') : status.kind === 'none' ? t('catalogue:lunii.status.none') : status.kind === 'check' ? t('catalogue:lunii.status.check', { name: who }) : who;
  const stateLabel = status.kind === 'check' ? t('catalogue:lunii.status.checkState') : status.kind === 'ready' ? t('catalogue:lunii.status.readyState') : label;
  const names = connected.map(d => d.name || t('catalogue:lunii.name')).join(', ');
  const catalogueHint = status.kind === 'opening' ? who : status.kind === 'mount' ? who : status.kind === 'none' ? t('catalogue:lunii.status.hintNone') : status.kind === 'check' ? t('catalogue:lunii.status.hintCheck') : t('catalogue:lunii.status.hintReady');
  const hint = onOpenCatalogue
    ? ['ready', 'check'].includes(status.kind)
      ? t('catalogue:lunii.status.editorHint', { name: names, state: stateLabel })
      : t('catalogue:lunii.status.namedHint', { name: names || who, hint: stateLabel })
    : offerHelp ? t('catalogue:lunii.connectionTitle')
      : status.kind === 'none' ? catalogueHint
      : ['mount', 'opening'].includes(status.kind) ? names
        : t('catalogue:lunii.status.namedHint', { name: names, hint: catalogueHint });
  function activate() {
    if (offerHelp) { setHelpOpen(true); return; }
    if (device) lunii.store.selectDevice(device.id);
    if (status.kind === 'mount') { void (onMount ? onMount(device.id) : lunii.store.inspect(device.id, true)); return; }
    lunii.store.collapse(onOpenCatalogue ? false : !lunii.luniiPanelCollapsed);
    onOpenCatalogue?.();
  }
  const togglesPanel = !offerHelp && !onOpenCatalogue && !['mount', 'opening'].includes(status.kind);
  const showNameAndState = !editor && status.kind === 'check';
  const visibleLabel = status.count > 1 ? who : editor && status.kind === 'check' ? t('catalogue:lunii.status.editorCheck') : showNameAndState ? who : label;
  const nameClass = status.count === 1 && (status.kind === 'ready' || showNameAndState);
  const pill = <Tooltip text={hint} asChild wrap><button type="button" id="lunii-status-pill" className={`lunii-status-pill lunii-status-pill--${status.kind}${editor ? ' editor-lunii-status' : ''}`} aria-haspopup={offerHelp ? 'dialog' : undefined} aria-expanded={togglesPanel ? expanded : undefined} aria-controls={togglesPanel && status.hasPanel ? 'lunii-tabpanel' : undefined} disabled={(!offerHelp && !status.hasPanel) || status.kind === 'opening'} aria-busy={status.kind === 'opening' || undefined}
    aria-label={`${label}. ${hint}`} onClick={activate}>
    <span className="lunii-status-dot" aria-hidden="true" /><LuniiIcon width={14} height={14} aria-hidden="true" /><span className="lunii-status-label"><span className={nameClass ? 'lunii-status-name' : 'lunii-status-state'}>{visibleLabel}</span>{showNameAndState ? <span className="lunii-status-state">{t('catalogue:lunii.status.checkSuffix', { state: stateLabel })}</span> : null}</span>
  </button></Tooltip>;
  if (!offerHelp || !helpOpen) return pill;
  const close = () => setHelpOpen(false);
  const title = t('catalogue:lunii.connectionTitle');
  return <>{pill}<ContentDialog label={title} onClose={close}>
    <header className="dialog-header"><h2>{title}</h2></header>
    <p className="dialog-message">{t('catalogue:lunii.connectionHelp')}</p>
    <footer className="dialog-actions"><Button onClick={close}>{t('catalogue:data.close')}</Button></footer>
  </ContentDialog></>;
}
