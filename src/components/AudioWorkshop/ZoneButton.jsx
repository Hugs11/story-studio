// Bouton d'icône des barres de l'atelier (maquette `.zb`) : nom (et raccourci) puis explication dans l'infobulle.
import { Tooltip } from '../common/Tooltip';

export function ZoneButton({
  icon, name, detail = null, onClick, disabled = false, className = '', pressed, id, children, ...rest
}) {
  return (
    <Tooltip text={<>{name}{detail ? <><br />{detail}</> : null}</>} placement="above">
      <button
        type="button"
        id={id}
        className={`zb ${className}`}
        aria-label={name}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
        {...rest}
      >
        {icon}{children}
      </button>
    </Tooltip>
  );
}
