import i18next from 'i18next';

export const RELEASE_NOTES = Object.freeze({
  version: '0.9.15',
  date: '2026-12-26',
  highlights: [
    ['common:releaseNotes.current.pictograms.title', 'common:releaseNotes.current.pictograms.detail'],
    ['common:releaseNotes.current.podcastSearch.title', 'common:releaseNotes.current.podcastSearch.detail'],
    ['common:releaseNotes.current.youtubeChapters.title', 'common:releaseNotes.current.youtubeChapters.detail'],
    ['common:releaseNotes.current.dropFiles.title', 'common:releaseNotes.current.dropFiles.detail'],
    ['common:releaseNotes.current.trimSeries.title', 'common:releaseNotes.current.trimSeries.detail'],
    ['common:releaseNotes.current.voiceMicrophone.title', 'common:releaseNotes.current.voiceMicrophone.detail'],
  ],
  fixes: [
    ['common:releaseNotes.current.wholeImages.title', 'common:releaseNotes.current.wholeImages.detail'],
    ['common:releaseNotes.current.storyEndings.title', 'common:releaseNotes.current.storyEndings.detail'],
    ['common:releaseNotes.current.catalogueBackup.title', 'common:releaseNotes.current.catalogueBackup.detail'],
    ['common:releaseNotes.current.helpfulMessages.title', 'common:releaseNotes.current.helpfulMessages.detail'],
  ],
  chores: [],
  discordUrl: 'https://discord.gg/XrpRm5PTG7',
  changelogUrl: 'https://github.com/Hugs11/story-studio/blob/main/CHANGELOG.md',
});

export function shouldShowReleaseNotes(appVersion, seenVersion, language = i18next.resolvedLanguage ?? i18next.language ?? 'fr') {
  // Les notes traduites commencent à la 0.9.10 ; conserver les notes FR historiques.
  const [major, minor, patch] = RELEASE_NOTES.version.split('-')[0].split('.').map(Number);
  const predatesTranslations = major === 0 && (minor < 9 || (minor === 9 && patch < 10));
  if (predatesTranslations && !['fr', 'pseudo'].includes(language.split('-')[0])) return false;
  return appVersion === RELEASE_NOTES.version && seenVersion !== appVersion;
}
