import { useCallback, useRef, useState } from 'react';
import { catalogueApi } from '../store/catalogue/catalogueApi.js';
import { luniiDeviceApi } from '../store/catalogue/luniiDeviceApi.js';
import { sendRefusal } from '../store/catalogue/luniiSend.js';
import { launchLuniiSend, luniiSendSession } from '../store/catalogue/luniiSendLaunch.js';
import { activeProjectAccessSaved, openProjectSendSelection } from '../store/projectSessionAccess.js';

const SAVED_LEASE_WAIT_MS = 3000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// An update names the story as it is on the Lunii: the pack title, else the project.
const replacementTitle = project => project?.pack?.title || project?.title;

// The saved state reaches the editor lease on the render that follows the save
// (and a first save installs the lease afterwards): wait for it, bounded.
export async function waitSavedLease(saved = activeProjectAccessSaved, limit = SAVED_LEASE_WAIT_MS, step = 50) {
  for (let waited = 0; ; waited += step) {
    if (saved()) return true;
    if (waited >= limit) return false;
    await pause(step);
  }
}

/**
 * « Envoyer sur la Lunii » from an editor: asks the engine for an « open project » selection, then takes the same
 * route as the Catalogue (`launchLuniiSend`: same queue entry, same command, same bilan).
 * The editor follows the send by the queue alone; the Catalogue tracker is not needed.
 * Returns `send(device)`, the refusal to show (warning until the next gesture) and its reset.
 */
export function useEditorLuniiSend({
  lunii, project, onSave, applyAudio, confirmReplacement = async () => false,
  api = luniiDeviceApi, sessionKey = null,
  waitSaved = waitSavedLease, selectOpenProject = openProjectSendSelection,
}) {
  const [refusal, setRefusal] = useState(null);
  const latest = useRef({});
  latest.current = { lunii, project, onSave, applyAudio, confirmReplacement };
  const send = useCallback(async function send(device, onQueued) {
    setRefusal(null);
    const refuse = error => { setRefusal(error?.userMessage ?? error ?? { code: 'STORYTELLER_WRITE_FAILED', params: {} }); return null; };
    const early = sendRefusal(device);
    if (early) return refuse({ code: early, params: {} });
    const { project: before, onSave: save } = latest.current;
    let savedPath = before?.savePath;
    const needsSave = before?.dirty || !before?.hasSavePath;
    // Without a UUID only the saved project can identify the destination story.
    const saveFirst = needsSave && !before?.pack?.uuid;
    if (saveFirst) {
      savedPath = await save?.({ quiet: true });
      if (!savedPath) return null;
    }
    if ((!needsSave || saveFirst) && !await waitSaved()) return refuse({ code: 'STORYTELLER_PROJECT_SAVE_REQUIRED', params: {} });
    const inspected = latest.current.lunii.store.getSnapshot().luniiDevices.find(d => d.id === device.id);
    const blocked = sendRefusal(inspected);
    if (blocked) return refuse({ code: blocked, params: {} });
    const project = latest.current.project;
    let replace, replacement;
    // The name sent on the Lunii (title of the pack sheet, first send only): its single source for the bilan.
    let sentTitle = null;
    try {
      const result = await api.mirror(device.id, { keys: project?.pack?.uuid ? [project.pack.uuid] : [], editorPath: savedPath });
      const mirror = result.stories.at(-1);
      if (!mirror) return refuse({ code: 'STORYTELLER_PROJECT_SAVE_REQUIRED', params: {} });
      const update = mirror.state !== 'absent';
      if (update && !mirror.expectedPayload) return refuse({ key: 'catalogue:lunii.replacement.unreadable', params: {} });
      // A modified lease can only supply the payload signature, not compare versions.
      const display = before?.dirty && mirror.state === 'unknown' ? { ...mirror, state: 'outdated' } : mirror;
      const answer = await latest.current.confirmReplacement({ device, title: replacementTitle(project), mirror: display, dirty: needsSave && !saveFirst });
      if (answer !== true && !answer?.audio && !answer?.title) return null;
      // First send: the pack sheet has already written its changes (one undoable step) and names the story.
      // `changed` says whether the project changed, hence whether it needs saving before the send.
      const sheetChanged = answer?.changed === true;
      if (answer?.title) sentTitle = answer.title;
      if (answer?.audio) latest.current.applyAudio(answer.audio);
      if ((needsSave && !saveFirst) || answer?.audio || sheetChanged) {
        savedPath = await save?.({ quiet: true });
        if (!savedPath) return null;
        if (!await waitSaved()) return refuse({ code: 'STORYTELLER_PROJECT_SAVE_REQUIRED', params: {} });
        // A new identity needs its own inspection and consent. Never refresh an agreed signature.
        if (latest.current.project?.pack?.uuid !== project?.pack?.uuid) return send(device, onQueued);
      }
      if (update) {
        replace = { expectedPayload: mirror.expectedPayload };
        let position = 0;
        const story = inspected.stories.find(story => {
          if (!story.hidden) position += 1;
          return story.key.toLowerCase() === mirror.uuid.toLowerCase();
        });
        replacement = { key: mirror.uuid, position: story?.hidden ? null : position, hidden: Boolean(story?.hidden) };
      }
    } catch (error) { return refuse(error); }
    let id;
    try { id = await selectOpenProject(savedPath); } catch (error) { return refuse(error); }
    // The mirror above held the engine reservation: an inventory read meanwhile must not refuse the send.
    await latest.current.lunii.store.awaitReadRelease?.(device.id);
    const { lunii: state, project: now } = latest.current;
    const current = state.store.getSnapshot().luniiDevices.find(d => d.id === device.id);
    const refusalCode = sendRefusal(current);
    if (refusalCode) return refuse({ code: refusalCode, params: {} });
    // The bilan names the story as it is sent: a first send, the name sent on the Lunii (else the project);
    // an update, the story as its confirmation did. Its id is the one-shot selection, never a path.
    const card = { id: `project:${id}`, title: (replace ? replacementTitle(now) : sentTitle ?? now?.title) || null };
    const queued = launchLuniiSend({
      store: state.store, api, session: luniiSendSession(sessionKey ?? catalogueApi()),
      deviceId: device.id, device: current, cards: [card], entries: [{ selection: { openProject: id, ...(replace ? { replace } : {}) }, card, replacement }],
    });
    if (queued) onQueued?.(Boolean(replace));
    return queued ? queued.finished : refuse(state.store.getSnapshot().error ?? { code: 'STORYTELLER_DEVICE_BUSY', params: {} });
  }, [api, sessionKey, waitSaved, selectOpenProject]);
  return { send, refusal, clearRefusal: useCallback(() => setRefusal(null), []) };
}
