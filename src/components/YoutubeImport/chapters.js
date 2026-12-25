export function videoKey(video) {
  return video.selectionKey || video.id || video.audioUrl;
}

export function initialSelection({ videos, hasNext }) {
  return videos?.length === 1 && !hasNext ? new Map([[videoKey(videos[0]), videos[0]]]) : new Map();
}

// Sans aucun chapitre assez long pour faire une histoire, il n'y a rien à proposer.
export function chapterGroups(videos, resolved, enabled) {
  if (!enabled) return [];
  return videos.flatMap(video => {
    const chapters = resolved.get(video.id) ?? video.chapters;
    const proposed = (chapters ?? []).map(chapter => ({
      ...chapter, checked: Boolean(chapter.title) && chapter.endSec - chapter.startSec >= 15,
    }));
    if (!proposed.some(chapter => chapter.checked)) return [];
    return [{ key: videoKey(video), title: video.title, chapters: proposed }];
  });
}

export function toggleChapters(groups, key, index) {
  return groups.map(group => {
    if (group.key !== key) return group;
    const all = group.chapters.every(c => c.checked);
    return {
      ...group,
      chapters: group.chapters.map((chapter, i) => {
        if (index !== undefined && i !== index) return chapter;
        return { ...chapter, checked: index === undefined ? !all : !chapter.checked };
      }),
    };
  });
}

export function selectedVideos(videos, groups, chapterTitle) {
  return videos.map(video => {
    const group = groups.find(g => g.key === videoKey(video));
    const selectedChapters = group?.chapters.filter(c => c.checked)
      .map(c => ({ title: chapterTitle(c), startSec: c.startSec, endSec: c.endSec }));
    return selectedChapters?.length ? { ...video, selectedChapters } : video;
  });
}
