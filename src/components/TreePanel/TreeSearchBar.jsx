import { useTreeTranslation } from '../../i18n/useTreeTranslation.jsx';
import { focusButtonOnMouseDown } from '../common/mouseFocus.js';
import { SEARCH_INPUT_PROPS } from '../common/searchInputProps.js';
import { translateTree as t } from '../../i18n/treePresentation.js';
// Barre de recherche du TreePanel : input + bouton clear.
// Extraite de TreePanel.jsx pour reduire la surface du composant parent.

import { Search } from '../icons/LucideLocal';
import { NodeColorFilterChips } from '../tree/NodeColorFilterChips.jsx';
import './TreeSearchBar.css';

export function TreeSearchBar({
  searchTerm,
  setSearchTerm,
  setSearchActive,
  inputRef,
  usedColors,
  selectedColors,
  onToggleColor,
  onClearSearch,
  children = null,
}) {
  useTreeTranslation();
  return (
    <div
      className="tree-search-controls"
      onMouseDown={focusButtonOnMouseDown}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)
          && !searchTerm
          && selectedColors.size === 0) {
          setSearchActive(false);
        }
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onClearSearch();
        inputRef.current?.blur();
      }}
    >
      <div className="tree-search-bar">
        <span className="tree-search-icon" aria-hidden="true">
          <Search size={13} strokeWidth={2} />
        </span>
        <input
          {...SEARCH_INPUT_PROPS}
          ref={inputRef}
          className="tree-search-input"
          type="text"
          placeholder={t("tree:search.query.placeholder")}
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              onClearSearch();
              inputRef.current?.blur();
            }
            e.stopPropagation();
          }}
        />
        {searchTerm ? (
          <button
            type="button"
            className="tree-search-clear"
            onClick={() => { setSearchTerm(''); inputRef.current?.focus(); }}
          >
            ×
          </button>
        ) : null}
      </div>
      <NodeColorFilterChips
        colors={usedColors}
        selectedColors={selectedColors}
        onToggle={onToggleColor}
      />
      {children}
    </div>
  );
}
