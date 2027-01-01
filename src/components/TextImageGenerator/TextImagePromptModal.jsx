import { useTranslation } from 'react-i18next';
import { translateAi as t } from '../../i18n/aiPresentation.js';
import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { generateTextImage } from './generateTextImage';
import { drawTextImage, TEXT_IMG_W, TEXT_IMG_H } from './drawTextImage';
import { Button } from '../common/Button';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useBackdropClick } from '../../hooks/useBackdropClick.js';
import { useProjectContext } from '../../store/ProjectContext';
import './TextImagePromptModal.css';

const OVERLAY_STYLE = {
  position: 'fixed',
  inset: 0,
  background: 'rgba(0, 0, 0, 0.55)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  zIndex: 10000,
  backdropFilter: 'blur(2px)',
};

export function TextImagePromptModal({ defaultText, workspaceDir: workspaceOverride, onConfirm, onCancel }) {
  useTranslation();
  const [text, setText] = useState(defaultText || '');
  const [generating, setGenerating] = useState(false);
  const canvasRef = useRef(null);
  const inputRef = useRef(null);
  const { workspaceDir: contextWorkspaceDir, mediaStorage } = useProjectContext();

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawTextImage(canvas.getContext('2d'), text || t("ai:textImage.title.fallback"));
  }, [text, t("ai:textImage.title.fallback")]);

  async function handleGenerate() {
    if (generating) return;
    setGenerating(true);
    try {
      const path = await generateTextImage(
        text || t("ai:textImage.title.fallback"),
        workspaceOverride || contextWorkspaceDir,
        { mediaStorage },
      );
      onConfirm(path);
    } finally {
      setGenerating(false);
    }
  }

  // Via la pile Escape partagée : ferme cette modale sans atteindre la surface
  // du dessous (funnel/éditeur), quel que soit l'élément qui a le focus.
  useEscapeKey(true, onCancel);
  const backdrop = useBackdropClick(onCancel);

  function handleKeyDown(e) {
    if (e.key === 'Enter') handleGenerate();
  }

  return createPortal(
    // data-modal-surface : overlay à styles inline, reconnu par la garde des
    // raccourcis globaux (utils/modalSurfaces.js).
    <div style={OVERLAY_STYLE} data-modal-surface="" {...backdrop}>
      <div className="text-img-box" onClick={e => e.stopPropagation()}>
        <div className="text-img-header">{t("ai:textImage.generation.title")}</div>
        <div className="text-img-body">
          <input
            ref={inputRef}
            className="field-input text-img-input"
            value={text}
            onChange={e => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t("ai:textImage.text.placeholder")}
            maxLength={200}
          />
          <canvas
            ref={canvasRef}
            width={TEXT_IMG_W}
            height={TEXT_IMG_H}
            className="text-img-preview"
          />
        </div>
        <div className="text-img-footer">
          <Button variant="ghost" onClick={onCancel}>{t("common:dialog.cancel.label")}</Button>
          <Button variant="primary-violet" onClick={handleGenerate} disabled={generating}>
            {generating ? t("ai:textImage.generation.progress") : t("ai:generation.submit.action")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
