import { Tooltip } from './Tooltip';
import './IconActionBar.css';

export function IconActionBar({ className, ...props }) {
  return <div className={className ? `icon-action-bar ${className}` : 'icon-action-bar'} {...props} />;
}

export function IconActionButton({
  label,
  tooltip = label,
  className = 'icon-action-button',
  children,
  ...props
}) {
  return (
    <Tooltip text={tooltip} placement="below">
      <button {...props} type="button" className={className} aria-label={label}>
        {children}
      </button>
    </Tooltip>
  );
}

export function IconActionGlyph({ Icon, className }) {
  return (
    <Icon
      className={className ? `icon-action-glyph ${className}` : 'icon-action-glyph'}
      aria-hidden="true"
      strokeWidth={2}
      absoluteStrokeWidth
    />
  );
}

export function IconActionGroup({ className, children }) {
  return <span className={`icon-action-group ${className}`}>{children}</span>;
}
