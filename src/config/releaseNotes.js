import i18next from 'i18next';

export const RELEASE_NOTES = Object.freeze({
  version: '0.9.16',
  date: '2027-01-02',
  highlights: [],
  fixes: [
    ['common:releaseNotes.current.closingWarning.title', 'common:releaseNotes.current.closingWarning.detail'],
    ['common:releaseNotes.current.soundsInPlace.title', 'common:releaseNotes.current.soundsInPlace.detail'],
    ['common:releaseNotes.current.importedMedia.title', 'common:releaseNotes.current.importedMedia.detail'],
    ['common:releaseNotes.current.correctTitles.title', 'common:releaseNotes.current.correctTitles.detail'],
    ['common:releaseNotes.current.importOrder.title', 'common:releaseNotes.current.importOrder.detail'],
    ['common:releaseNotes.current.betterSearch.title', 'common:releaseNotes.current.betterSearch.detail'],
    ['common:releaseNotes.current.cataloguePlace.title', 'common:releaseNotes.current.cataloguePlace.detail'],
    ['common:releaseNotes.current.macFixes.title', 'common:releaseNotes.current.macFixes.detail'],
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
