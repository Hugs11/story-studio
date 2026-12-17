export const MAX_RITUAL_COPIES = 500;
export const DEFAULT_BEDTIME_STORY_COUNT = 3;
export const BEDTIME_STORY_COUNTS = Object.freeze(Array.from({ length: 10 }, (_, index) => index + 1));
export const RITUAL_ENTRY_ID = 'story-studio-bedtime-ritual';
export const RITUAL_ENTRY_TYPE = 'ritual';
export const RITUAL_EXIT_STAGE_TYPE = 'story-studio-ritual-exit';
export const RITUAL_MEDIA_FIELDS = ['titleAudio', 'titleImage', 'messageAudio', 'messageImage'];

export function projectRitual(project) {
  const ritual = project?.globalOptions?.ritual;
  return project?.projectType === 'pack' && !project.nativeGraph && ritual?.enabled ? ritual : null;
}

export function ritualSourceSummary(entries, sourceMenuId, count) {
  let candidates = 0;
  const paths = [];
  let sourceExists = !sourceMenuId;
  const visit = (nodes, inside) => {
    for (const node of nodes ?? []) {
      if (node.type === 'menu') {
        const selected = node.id === sourceMenuId;
        if (selected) sourceExists = true;
        visit(node.children, inside || selected);
      } else if (node.type === 'story' && inside && node.audio) {
        candidates += 1;
        if (paths.length < MAX_RITUAL_COPIES) paths.push(node.audio);
      }
    }
  };
  visit(entries, !sourceMenuId);
  const poolSize = paths.length;
  return { sourceExists, candidates, poolSize, paths, count: poolSize ? Math.min(count, Math.floor(MAX_RITUAL_COPIES / poolSize)) : 0 };
}
