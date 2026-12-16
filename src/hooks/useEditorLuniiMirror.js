import { useEffect, useState, useSyncExternalStore } from 'react';
import { projectAccessRevision, subscribeProjectAccess } from '../store/projectSessionAccess.js';
import { luniiDeviceApi } from '../store/catalogue/luniiDeviceApi.js';

/** Retain presence while rereading, but only a fresh result can claim current. */
export function useEditorLuniiMirror(device, project, api = luniiDeviceApi) {
  const revision = useSyncExternalStore(subscribeProjectAccess, projectAccessRevision, projectAccessRevision);
  const [result, setResult] = useState(null);
  const id = device?.id;
  const stories = device?.stories;
  const path = project?.savePath;
  const saved = project?.lastSavedAt;
  const uuid = project?.pack?.uuid;
  const dirty = project?.dirty;
  const busy = device?.busy;
  useEffect(() => {
    let active = true;
    setResult(previous => previous?.story?.state === 'current' ? { ...previous, story: { ...previous.story, state: 'outdated' } } : previous);
    // A modified lease cannot compare the saved project. Keep the last reading
    // until save or undo, falling back to the device inventory on a new inspection.
    if (id && (path || uuid) && !busy && !(dirty && path)) {
      void api.mirror(id, { keys: uuid ? [uuid] : [], editorPath: path }).then(value => {
        if (active) setResult({ id, path, saved, stories, uuid, story: value.stories.at(-1) ?? null });
      }).catch(() => {
        if (active) setResult(null);
      });
    }
    return () => { active = false; };
  }, [api, id, stories, path, saved, uuid, busy, dirty, revision]);
  if (!result || result.id !== id || result.uuid !== uuid || (!uuid && result.path !== path)) return null;
  if (dirty && (result.stories !== stories || result.story?.state === 'unknown')) return null;
  if (result.path === path && result.saved === saved && result.stories === stories && !busy) return result.story;
  return result.story?.state === 'current' ? { ...result.story, state: 'outdated' } : result.story;
}
