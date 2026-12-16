// La puce de destination des éditeurs : « Dossier » ou une Lunii prête, par son nom.
import { useState } from 'react';
import { useCatalogueTranslation } from '../../i18n/useCatalogueTranslation.js';
import { luniiStatus } from '../../store/catalogue/luniiStatus.js';
import { FOLDER } from '../../store/editorDestination.js';
import { Tooltip } from '../common/Tooltip.jsx';
import { Button } from '../common/Button.jsx';
import { Check, Folder, Eject } from '../icons/LucideLocal.jsx';
import { LuniiIcon } from '../icons/LuniiIcon.jsx';
import { MenuPopover } from './MenuPopover.jsx';

const icon = Icon => <Icon className="chrome-icon" aria-hidden="true" strokeWidth={2} absoluteStrokeWidth />;

/** The chip that chooses the destination, shown only when at least one Lunii can receive. */
export function DestinationChip({ destination, lunii, onChoose, onEject, mirror }) {
  const { t } = useCatalogueTranslation();
  const [open, setOpen] = useState(false);
  const folder = destination.kind === FOLDER;
  const name = device => device.name || t('catalogue:lunii.name');
  const label = folder ? t('catalogue:lunii.destination.folder') : name(destination.device);
  const hint = !folder && mirror?.state === 'unknown' ? t('catalogue:lunii.replacement.unknownVersion') : folder ? t('catalogue:lunii.destination.folderHint') : t('catalogue:lunii.destination.luniiHint', { name: label });
  function choose(value) { setOpen(false); onChoose(value); }
  const device = !folder && lunii.luniiDevices.find(item => item.id === destination.device.id);
  const radio = (key, checked, Icon, title, detail, value) => (
    <button type="button" key={key} role="menuitemradio" aria-checked={checked} className="project-menu-item editor-destination-option" onClick={() => choose(value)}>
      {Icon === LuniiIcon ? <LuniiIcon width={16} height={16} aria-hidden="true" className="chrome-icon" /> : icon(Icon)}
      <span><strong>{title}</strong><small>{detail}</small></span>
      <span className="editor-destination-check" aria-hidden="true">{checked ? icon(Check) : null}</span>
    </button>
  );
  return (
    <div className="editor-destination-group">
      <MenuPopover open={open} onOpenChange={setOpen} activation="click" label={t('catalogue:lunii.destination.menu')}
        title={t('catalogue:lunii.destination.menu')}
        trigger={() => (
          <Tooltip text={hint} disabled={open} asChild wrap>
            <button type="button" id="lunii-status-pill" aria-haspopup="menu" aria-expanded={open} aria-label={`${label}. ${hint}`}
              className={`lunii-status-pill lunii-status-pill--${folder ? 'folder' : luniiStatus([destination.device]).kind} editor-lunii-status editor-destination`}
              onClick={() => setOpen(value => !value)}>
              {folder ? icon(Folder) : <><span className="lunii-status-dot" aria-hidden="true" /><LuniiIcon width={14} height={14} aria-hidden="true" /></>}
              <span className="lunii-status-label"><span className={folder ? 'lunii-status-state' : 'lunii-status-name'}>{label}</span></span>
            </button>
          </Tooltip>
        )}>
        {radio('folder', folder, Folder, t('catalogue:lunii.destination.folder'), t('catalogue:lunii.destination.folderDetail'), FOLDER)}
        {destination.targets.map(device => radio(device.id, !folder && destination.device.id === device.id, LuniiIcon, name(device), (!folder && destination.device.id === device.id && mirror?.state === 'unknown') ? t('catalogue:lunii.replacement.unknownVersion') : t('catalogue:lunii.destination.luniiDetail'), device.id))}
      </MenuPopover>
      {device && !['disconnected', 'ejected'].includes(device.state) && (
        <Tooltip text={device.ejectPending ? t('catalogue:lunii.ejectQueue.pending') : device.busy ? t('catalogue:lunii.ejectQueue.ejectLater') : t('catalogue:lunii.eject')} wrap>
          <Button size="sm" variant="icon" disabled={device.state === 'opening' || !!device.ejectPending}
            onClick={() => onEject(device)} aria-label={t('catalogue:lunii.eject')}><Eject width={16} height={16} /></Button>
        </Tooltip>
      )}
    </div>
  );
}
