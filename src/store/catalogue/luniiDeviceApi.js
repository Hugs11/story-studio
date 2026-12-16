// Injectable headless Lunii facade; selections always designate catalogue entries.
import { convertFileSrc } from '@tauri-apps/api/core';
import { coverAddress } from './coverAddress.js';
import { toCatalogueError } from './catalogueApi.js';
import { releaseTauriListener } from '../../utils/tauriListener.js';
import { getPackAudioEdgeSilenceSettings } from '../../config/audioProcessing.js';
import { syncActiveProjectAccess, activeProjectMirrorAccess } from '../projectSessionAccess.js';

export function luniiCoverAddress(path, convert = convertFileSrc) {
  return typeof path === 'string' && /^\/[a-f0-9-]+\/[a-f0-9-]+$/i.test(path)
    ? `${convert('', 'lunii-cover').replace(/\/+$/, '')}${path}` : null;
}
export function luniiStoryCover(story, convert = convertFileSrc) {
  return luniiCoverAddress(story?.coverPath, convert) ?? coverAddress(story?.catalogueFicheId, story?.catalogueCoverSignature, convert);
}
export function createLuniiDeviceApi(bridge = {}) {
  async function call(command, args) {
    try {
      const invoke = bridge.invoke ?? (await import('@tauri-apps/api/core')).invoke;
      return await invoke(command, args);
    } catch (error) { throw toCatalogueError(error); }
  }
  return {
    list: () => call('lunii_device_list'),
    getOperation: operationId => call('catalogue_get_operation', { operationId, limit: 100, cursor: null }),
    open: (deviceId, { readOnly } = {}) => call('lunii_device_open', { deviceId, ...(readOnly === undefined ? {} : { readOnly }) }),
    inspect: (deviceId, { readOnly } = {}) => call('lunii_device_inspect', { deviceId, ...(readOnly === undefined ? {} : { readOnly }) }),
    // Read only; the engine returns { stories: [{ uuid, state, expectedPayload }] }.
    // state: absent | unknown | current | outdated. No local paths in results.
    // expectedPayload: string|null, the current lightweight index/length signature.
    // After confirmation, pass it unchanged as selection.replace.expectedPayload
    // (catalogue exemplar or openProject). This is not the full payload digest.
    // editorPath is compared with the active editor lease, never opened directly.
    // Missing/modified/expired lease: UUID states without input comparison (never current).
    mirror: async (deviceId, { keys = [], editorPath = null } = {}) => {
      await syncActiveProjectAccess();
      return call('lunii_device_mirror', {
        deviceId, keys, projectAccess: activeProjectMirrorAccess(editorPath),
        audioEdgeSilence: getPackAudioEdgeSilenceSettings(),
      });
    },
    // A requestId identifies one attempt, including reservation failures. After
    // rejection, retry with a new requestId; reusing it only retrieves its receipt.
    send: async ({ deviceId, selection, position = null, requestId }) => {
      await syncActiveProjectAccess();
      return call('lunii_device_send', {
        deviceId, selection, position, requestId, audioEdgeSilence: getPackAudioEdgeSilenceSettings(),
      });
    },
    cancel: operationId => call('lunii_device_cancel', { operationId }),
    remove: (deviceId, keys) => call('lunii_device_remove', { deviceId, keys }),
    reorder: (deviceId, keys) => call('lunii_device_reorder', { deviceId, keys }),
    hide: (deviceId, key, hidden) => call('lunii_device_hide', { deviceId, key, hidden }),
    nameStory: (deviceId, key, title) => call('lunii_device_name_story', { deviceId, key, title }),
    rename: (deviceId, name) => call('lunii_device_rename', { deviceId, name }),
    repair: deviceId => call('lunii_device_repair', { deviceId }),
    // inspect: state="replacementPending", replacementPending=true; passive reads never resume.
    // Explicit, replayable recovery; returns the same inspection/outcomes envelope as restore.
    resumeReplacement: deviceId => call('lunii_device_resume_replacement', { deviceId }),
    releaseQuarantines: deviceId => call('lunii_device_release_quarantines', { deviceId }),
    restore: deviceId => call('lunii_device_restore', { deviceId }),
    orphan: ({ deviceId, key, restore, knownUuid = null }) => call('lunii_device_orphan', { deviceId, key, restore, knownUuid }),
    restoreOrphans: (deviceId, items) => call('lunii_device_orphans_restore', { deviceId, items }),
    repatriate: (deviceId, key, requestId, workspaceDir, archiveName) => call('lunii_device_repatriate', { deviceId, key, requestId, workspaceDir, archiveName }),
    eject: deviceId => call('lunii_device_eject', { deviceId }),
    async onDevicesChanged(callback) {
      const listen = bridge.listen ?? (await import('@tauri-apps/api/event')).listen;
      const unlisten = await listen('lunii-devices-changed', event => callback(event.payload));
      return () => releaseTauriListener(unlisten);
    },
    async onCatalogueChanged(callback) {
      const listen = bridge.listen ?? (await import('@tauri-apps/api/event')).listen;
      const unlisten = await listen('catalogue-changed', event => callback(event.payload));
      return () => releaseTauriListener(unlisten);
    },
  };
}
export const luniiDeviceApi = createLuniiDeviceApi();
