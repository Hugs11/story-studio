import { useCallback, useRef, useState } from 'react';
import {
  buildMediaAudioToolRequest,
  validateMediaAudioToolRequest,
} from '../store/mediaToolContext.js';
import { mediaRefusal, translateMedia } from '../i18n/mediaPresentation.js';
import { useProjectScopedState } from './useProjectScopedState.js';

let requestSequence = 0;

function nextRequestId() {
  requestSequence += 1;
  return `media-tool-${Date.now()}-${requestSequence}`;
}

export function useMediaToolBridge({
  project,
  statusByPath,
  openMediaTab,
  workEpochRef,
}) {
  // Le refus appartient à la session du projet : il disparaît à sa fermeture ou au projet suivant.
  const [refusal, setRefusal] = useProjectScopedState(workEpochRef);
  const [activeRequest, setActiveRequest] = useState(null);
  const activeRequestRef = useRef(null);
  const projectRef = useRef(project);
  const statusByPathRef = useRef(statusByPath);
  const projectRevisionRef = useRef(0);
  const previousProjectRef = useRef(project);

  if (previousProjectRef.current !== project) {
    previousProjectRef.current = project;
    projectRevisionRef.current += 1;
  }
  projectRef.current = project;
  statusByPathRef.current = statusByPath;
  activeRequestRef.current = activeRequest;

  const openMediaAudioTool = useCallback((spec) => {
    setRefusal(null);
    const built = buildMediaAudioToolRequest({
      project: projectRef.current,
      statusByPath: statusByPathRef.current,
      entryIds: spec?.entryIds,
      origin: spec?.origin,
      tool: spec?.tool,
      requestId: nextRequestId(),
    });
    if (!built.valid) {
      setRefusal({
        get title() { return translateMedia('media:tool.unavailable.title'); },
        get message() { return built.reason; },
        variant: 'warning',
      });
      return built;
    }
    const request = {
      ...built.request,
      status: 'pending',
      projectRevision: projectRevisionRef.current,
    };
    activeRequestRef.current = request;
    setActiveRequest(request);
    openMediaTab?.();
    return { valid: true, request };
  }, [openMediaTab, setRefusal]);

  const acknowledgeRequest = useCallback((requestId) => {
    setActiveRequest((current) => {
      if (!current || current.requestId !== requestId || current.status !== 'pending') return current;
      const next = { ...current, status: 'active' };
      activeRequestRef.current = next;
      return next;
    });
  }, []);

  const invalidateRequest = useCallback((requestId = null) => {
    setActiveRequest((current) => {
      if (requestId && current?.requestId !== requestId) return current;
      activeRequestRef.current = null;
      return null;
    });
  }, []);

  const validateRequest = useCallback((request) => {
    if (!request || activeRequestRef.current?.requestId !== request.requestId) {
      return mediaRefusal({ valid: false, code: 'inactive-request' }, 'media:tool.refusal.inactiveRequest');
    }
    if (request.projectRevision !== projectRevisionRef.current) {
      return mediaRefusal({ valid: false, code: 'project-changed' }, 'media:tool.refusal.projectChanged');
    }
    return validateMediaAudioToolRequest(projectRef.current, request, statusByPathRef.current);
  }, []);

  return {
    activeRequest,
    refusal,
    closeRefusal: () => setRefusal(null),
    openMediaAudioTool,
    acknowledgeRequest,
    invalidateRequest,
    validateRequest,
  };
}
