import { useTranslation } from 'react-i18next';
import { graphTranslationEngine, translateGraph as t } from '../../i18n/graphPresentation.js';
import { presentUserMessage } from '../../i18n/userMessage.js';
import { NotificationToast, NOTICE_DEFAULT_MS } from '../common/NotificationToast.jsx';
import { TechnicalDetail } from '../common/UserMessage.jsx';

const NOTICE_TEXT = {
  'viewport-rejected': 'graph:canvas.savedCameraPositionCannotBeUsedViewFittedAgain.label',
  'anchors-ignored': 'graph:canvas.anchors.ignoredCount',
  'cache-unreadable': 'graph:canvas.previousViewCannotBeReadViewRebuilt.label',
  'cache-failure': 'graph:canvas.cache.armed',
};

function viewNoticeTitle(notice) {
  if (notice.kind === 'cache-failure' && notice.disarmed) return t('graph:canvas.cache.disarmed');
  return NOTICE_TEXT[notice.kind] ? t(NOTICE_TEXT[notice.kind], { count: notice.count }) : t('graph:canvas.notice.fallback');
}

// Passing canvas messages, shown in the common notification stack. States that
// explain an empty canvas (loading, engine unavailable) stay on the stage.
export function GraphCanvasNotices({
  linkNotice, onCloseLink, clampNotice, onCloseClamp, viewNotices, onCloseView,
}) {
  useTranslation('graph', { i18n: graphTranslationEngine() });
  const axes = clampNotice?.axes;
  return (
    <>
      {/* A refused link changed nothing, so this warning closes by itself. */}
      <NotificationToast
        severity="warning"
        autoCloseMs={NOTICE_DEFAULT_MS}
        visible={Boolean(linkNotice)}
        title={t('graph:feedback.refusal.toast.title')}
        detail={linkNotice && t(linkNotice)}
        onClose={onCloseLink}
      />
      <NotificationToast
        severity="info"
        visible={Boolean(clampNotice)}
        title={axes?.x && axes?.y ? t('graph:canvas.position.both') : axes?.x ? t('graph:canvas.position.x') : t('graph:canvas.position.y')}
        resetKey={clampNotice}
        onClose={onCloseClamp}
      />
      {viewNotices.map((notice) => {
        const { technicalDetail } = presentUserMessage(notice.message);
        return (
          <NotificationToast
            key={notice.kind}
            severity={notice.kind === 'cache-failure' ? 'warning' : 'info'}
            visible
            title={viewNoticeTitle(notice)}
            detail={technicalDetail ? <TechnicalDetail value={technicalDetail} /> : null}
            resetKey={notice}
            onClose={() => onCloseView(notice)}
          />
        );
      })}
    </>
  );
}
