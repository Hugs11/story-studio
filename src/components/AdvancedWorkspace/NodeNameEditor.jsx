import { graphTranslationEngine } from '../../i18n/graphPresentation.js';
import { useTranslation } from 'react-i18next';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { commitNodeName, stageNodeName } from '../../store/advancedAuthoring/pendingNodeName.js';
import { advancedGestures, graphNode, presence } from '../../store/projectModel/advancedGestures.js';

// Champ commun aux Écrans et Actions. Il reprend les interactions du renommage
// inline du Libre : Entrée valide, Échap annule, le flou valide, et une valeur
// inchangée n'envoie aucun geste.
export function NodeNameEditor({
  kind,
  node,
  disabled = false,
  focusRequested = false,
  onFocusHandled = null,
  onGesture,
}) {
  const { t } = useTranslation('graph', { i18n: graphTranslationEngine() });
  const authored = node.name?.presence === 'value' ? String(node.name.value ?? '') : '';
  const [draft, setDraft] = useState(authored);
  const inputRef = useRef(null);
  const discardRef = useRef(null);

  useLayoutEffect(() => () => discardRef.current?.(), [authored, node.path]);

  useEffect(() => { setDraft(authored); }, [authored, node.path]);
  useEffect(() => {
    if (!focusRequested) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    onFocusHandled?.();
  }, [focusRequested, onFocusHandled]);

  const updateName = (value) => {
    if (disabled || node.uniqueId !== true) return;
    setDraft(value);
    discardRef.current?.();
    if (value === authored) return;
    const target = kind === 'stage' ? graphNode.stage(node.uuid) : graphNode.action(node.id);
    discardRef.current = stageNodeName(() => onGesture(advancedGestures.setNodeName(target, presence.value(value))));
  };

  return (
    <input
      ref={inputRef}
      className="field-input advanced-field__name-input"
      value={draft}
      aria-label={t("graph:name.field.aria")}
      readOnly={disabled}
      disabled={node.uniqueId !== true}
      onChange={(event) => updateName(event.target.value)}
      onBlur={commitNodeName}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          discardRef.current?.();
          setDraft(authored);
          event.currentTarget.blur();
        }
      }}
    />
  );
}
