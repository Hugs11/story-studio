import { createElement, isValidElement } from 'react';
import { useMessageLanguage } from '../i18n/useMessageLanguage.js';
import { presentStoredError } from '../i18n/userMessage.js';
import { getMenuMutationMessage } from '../store/projectModel/menuDepth.js';
import { NotificationToast } from '../components/common/NotificationToast.jsx';

export function useMenuMutationNotice({ mutationError, clearMutationError }) {
  useMessageLanguage();
  const rejection = mutationError && getMenuMutationMessage(mutationError);
  return createElement(NotificationToast, {
    severity: 'warning',
    visible: Boolean(rejection),
    title: rejection && (isValidElement(rejection.title) ? rejection.title : presentStoredError(rejection.title)),
    detail: rejection && presentStoredError(rejection.message),
    onClose: clearMutationError,
  });
}
