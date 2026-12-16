import { Send } from '../components/icons/LucideLocal.jsx';
import { useOptionalErrorDialog } from '../components/common/Dialog.jsx';
import { useCatalogueTranslation } from '../i18n/useCatalogueTranslation.js';
import { replacementConfirmation } from '../store/catalogue/luniiReplacement.js';

export function useLuniiReplacement() {
  const { t } = useCatalogueTranslation();
  const dialog = useOptionalErrorDialog();
  return request => dialog?.showChoiceDialog({ ...replacementConfirmation(t, request), icon: Send, form: request.form }) ?? Promise.resolve(false);
}
