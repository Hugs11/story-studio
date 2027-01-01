# Changelog

This changelog is intentionally concise. It summarizes the main public features
added to Story Studio over time, without mirroring every internal commit.

GitHub Releases carry the detailed notes and downloadable installers for each
public version; this file stays as the concise project history.

---

## [0.9.16] - 2027-01-02

Story Studio 0.9.16 is a maintenance release with no new features. It closes the remaining ways to lose work when
leaving the app, keeps sounds and titles intact, and fixes several dozen problems in the editors, the Media library,
the Catalogue and on macOS.

### Changed

- The app can no longer be closed while a pack is being created. You can go back to the home screen: the creation
  continues.
- Chosen podcast episodes are imported from oldest to newest when their dates are known. The list still shows the
  most recent first.
- Simple editor: the story has a single form, which now includes "Pause button".
- Deleting a media file from the disk is limited to files stored for the open project, so a file used by another
  project is no longer lost.
- File sizes in the Media library use the same units as the Catalogue.

### Fixed

**Closing the app**

- macOS: Cmd+Q asks before closing a project with unsaved changes.
- The app asks before closing with an unfinished audio montage, image edit or batch of pictograms.
- Catalogue: the field being edited is saved when the app closes; if the value is refused, the app stays open and
  shows why.
- Escape in the image editor, or a text selection that ends outside a dialog, no longer closes it and loses your input.

**Projects**

- A sound renamed in a project is still found after leaving without saving.
- Changes made in a safety copy are saved under a new name instead of being deleted with the copy, and audio edits
  can be modified from it.
- "Resume" in the Catalogue offers to save the open project first, and keeps it open if the recovery fails.
- A story copied before the first save keeps its sound and image when pasted.
- "Continue in the graph editor…" keeps podcast and YouTube follows.

**Editors**

- A generated voice or a microphone recording goes to the field it was made for, even if you select something else.
- Menu editor: Shift+click and the arrow keys no longer select stories hidden by a search.
- Menu editor: a folder containing packs can be imported or dropped on the tree, and a message explains why a folder
  cannot go into its own subfolder.
- Menu editor: stories whose title contains characters such as "?" or ":" can be merged.
- Diagram: a mixed selection moves together, and refusals show while dragging.
- Graph editor: the name being typed is saved with Ctrl+S; the start Screen can no longer be cut or removed by mistake.
- Graph editor: canvas messages use the usual notifications instead of covering the graph.
- Simple editor: the only story can no longer be deleted, and the diagram no longer adds entries the pack ignores.
- Number fields keep what you type until you leave them.
- Simulator: the pause button follows the actual playback.
- Suggested voices follow the language of the app until you choose one, and no longer read emojis aloud.

**Titles and images**

- Hyphens and punctuation are kept in imported titles, and long names fit inside title images.
- Packs without a title, and packs in the Lunii format, show a real name instead of a placeholder or an identifier.
- The file name of a pack no longer repeats a producer or bonus already present in its title.
- An edited image opens again from the original, and zooming out of a very large image no longer zooms in.

**Media, search and imports**

- Files just imported are shown and selected, even when a search, a filter or a tag was active.
- Backspace, copy, cut and paste in the Media library no longer act on the story.
- Numbered files are sorted naturally (1, 2, 10).
- Searches ignore accents and the type of apostrophe, including in podcast and YouTube lists; pictograms are found from
  plurals; the Catalogue can be searched by author and producer.
- The "Missing media" window can be resized and shows the end of long paths.

**Catalogue and Lunii**

- Opening or simulating a pack with a single version no longer asks which version to use.
- Favourites come back when a backup is imported, and the conflict choices are visible again.
- Undo only reverts a bulk edit while it is the last change.
- The grid keeps its position and keyboard focus when a card opens or closes.
- With two Lunii connected, the active tab stands out.

**macOS**

- Files dragged from the Finder land where you drop them on Retina displays.
- A keyboard shortcut can be changed after clicking it with the mouse.
- Spelling correction no longer rewrites searches.

## [0.9.15] - 2026-12-26

Story Studio 0.9.15 adds a library of pictograms suggested from your story names, podcast search by name, YouTube
compilations split into stories by chapter, and drag and drop from your computer almost everywhere. Images are no
longer stretched in packs.

### Added

**Pictograms**

- A library of 1,595 pictograms (Microsoft Fluent Emoji, white on black, 320×240) with search in French, English and
  Italian, themes, favourites and recent choices. It opens from the image field of a story, a folder, the top menu,
  a Screen, a pack cover or a Catalogue card (#20).
- Suggestions based on the name of the story.
- "Pictograms…" for several stories, folders or Screens at once, in the Menu and Graph editors: review the
  suggestions, then apply them in a single undoable step. Existing images are only replaced when you ask for it.
- "Story images", when importing a podcast or YouTube videos, replaces thumbnails with pictograms; "Review…" lets you
  change them before the import.

**Imports**

- Search for a podcast by its name.
- A YouTube video with chapters can become several stories, one per selected chapter (#18).
- "Try again" restarts only the episodes or videos that failed, and "Back to my selection" returns to your choices.
- Choose the folder where imported episodes go; the choice is remembered for a podcast you follow.
- Use the sound of .mp4, .mov, .3gp, .m4b, .wma, .amr, .aiff and .oga files.

**Drag and drop from your computer**

- Onto the home screen: sounds, images, a folder, a pack or a project.
- Onto an image or sound field, or onto a story in the tree.
- Onto the Catalogue to add a pack, or onto a connected Lunii to add it and send it.

**Sound, voice and images**

- "Trim the start or end…" in the Media library removes an intro or outro from several sounds at once, without
  touching the originals.
- Listen to a generated voice before choosing it.
- Microphone: pause a recording, move straight on to the next story, and confirm before a take is deleted.
- "Rotate" in the image editor.

**Lunii and Catalogue**

- The size of each story on the Lunii, and the space freed when you remove one.
- A reminder and a button to eject the Lunii after sending.
- "View in catalogue" from a story on the Lunii, and help when the Lunii does not appear.

### Changed

- Images that are not 4:3 are kept whole on black bars instead of being stretched, and phone photos are upright. The
  preview shows what the Lunii shows. Create an existing pack again to benefit; 4:3 images do not change.
- "Create clips…" is now "Open in the audio workshop…".
- A custom name now only names the ZIP file: the pack keeps its own title. A pack already shared with a custom name
  different from its title takes that title the next time it is created.
- When you modify a pack made with Story Studio, replacing the old one on the Lunii is now offered first.
- The home screen shows up to eight recent projects and every recoverable session; a project that cannot be found
  stays listed until you remove it.
- The end of a pack creation is easier to read, and common errors say what to do.
- First save of a project: a single question for unused media, "Keep" or "Delete".
- Menu editor: the "Imported interactive graph" card, limited to projects saved with 0.9.0 to 0.9.2, is gone; if such
  a project cannot be created faithfully, a message explains why.

### Fixed

**Editors**

- Menu editor: a custom ending added to an imported story plays by itself on the Lunii, and the pack opens again in
  the Menu editor with its ending.
- Menu editor: dragged stories and folders land exactly where the line shows.
- Menu editor: a story created in the top menu then moved into a folder returns to that folder at the end.
- Copying two linked stories together links the copies to each other.
- "Convert to an end sequence" keeps the sound, controls and destinations of the end message.
- "Merge stories" is no longer offered when the result could not be created.
- Diagram: Ctrl+click and Shift+click add to the selection.
- Graph editor: a duplicated or pasted Screen keeps its colour; "Preview from here" starts at the chosen position.
- "Continue in the graph editor…" keeps tags, spare sounds and editable montages.
- A pack title containing a hyphen ("Arc-en-ciel") is no longer cut when the pack is opened again.
- A custom file name is no longer lost when you edit the description, title or version.

**Audio and voices**

- A story whose title contains "...", "/" or ":" can get a generated voice.
- Audio workshop: a cut sound can be pasted after another one was added; pasting several blocks is all or nothing;
  deleting the first sound during playback no longer stops it.

**Projects, Catalogue and Lunii**

- An exported Catalogue backup can always be imported again, including backups already made; covers chosen from a file
  are left out of those older backups.
- Spaces typed while completing a Catalogue card are kept.
- Consolidating twice no longer overwrites the first copy, and the copy keeps tags, spare sounds, original photos and
  crops.
- A failed first save no longer duplicates the media.
- Pack assembly waits until every added pack has been read.
- Imported YouTube channels and playlists keep their titles in the language of the interface.
- Preferences no longer overflow in a small window.

## [0.9.14] - 2026-12-16

Story Studio 0.9.14 brings a new audio workshop that replaces the old audio tools, sending to the Lunii straight from
the editors, "Update on the Lunii" for stories already on the device, a native audio engine for playback and
recording, and support for the Lunii V2 (contributed by @nicorominet).

### Added

**Lunii**

- Lunii V2 (firmware 2.x) support, contributed by @nicorominet: Story Studio recognizes the device, reads your
  creations (first screen, bringing them back into the Catalogue) and writes to it (sending from a project, the
  Catalogue or an aggregate).
- Send to the Lunii from the Simple, Menu and Graph editors. A chip in the editor bar shows the connected Lunii and
  chooses the destination (a folder or a ready Lunii); the main button becomes "Send to Lunii". The story arrives
  with its title, description, ages and cover. On the first send, the "Audiobook details" window opens so you can
  check the title, description, cover and sound settings before sending; a default title must be replaced. Ctrl+G
  still generates into a folder.
- "Update on the Lunii": a story already on the Lunii is replaced by its new version, keeping its rank, its hidden
  state and its custom name. A confirmation names the story and the Lunii, the button reads "Up to date on the Lunii"
  when nothing changed, and the Catalogue offers "Update" instead of refusing a duplicate (drag and drop included).
  An interruption or an unplugged Lunii at any moment is recovered without losing the story; an interrupted update is
  announced and can be completed with "Finish the update".
- "Free up space" in the Lunii panel removes the copies an interrupted update left aside, after a confirmation.
- The name you give to a story is found again on another computer; the latest rename wins, and renaming or reverting
  to the original title in the Catalogue also reaches the Lunii.
- Eject the Lunii from the editor.

**Audio workshop**

- One audio workshop replaces the audio editor, the splitter and the assembler, including in the pack aggregator.
  "Edit audio" on a field opens it, with a source, a multitrack montage and an integrated Media panel.
- Montage gestures: place at the end, insert or overwrite blocks; select, move and trim with the mouse (Shift snaps);
  cut at the cursor; delete, close a gap, copy and paste; markers; right-click menus; its own Undo and Redo.
- Fades, crossfades ("Crossfade"), a gain line, track volume and adjustable track height.
- "Create clips…" from the tree, the Diagram or the Media library saves each clip as a new FLAC file without touching
  the original sound.
- "Merge stories" (right-click on consecutive stories, tree and graph): their sounds are put end to end in a montage
  you can reopen with "Edit audio", and the stories become one story, in one undoable step.
- "Combine" opens the workshop with the chosen sounds placed one after the other; "New montage" in the Media panel
  opens an empty workshop; "Save as a new sound" and "Reopen the edit" keep your montages editable.
- Listening: Space plays, J/K/L shuttle forward or backward from ×1 to ×8, the arrow keys move by 50 ms and play a
  short extract.
- Drag the playhead against the edge to scroll the view; the window can be resized from its edges and the Media column
  adjusted with the mouse or the keyboard; sizes are remembered.

**Media**

- Rename a media from the Media library ("Rename…" or F2): the file is renamed on disk, its extension kept, and the
  project and montages follow.
- "Assign to…" in the Media library shows where a media is used and assigns it to a compatible field.
- Double-click a sound to open it in the audio workshop; a quick listening mode (Space, a bar to move forward, the
  arrow keys to go to the next sound) works from the library.
- Record a sound or generate a voice straight from the Media bar: the file lands in the library, selected, without
  creating a story.

**Microphone**

- Recordings are cleaned automatically (hiss, fan, background noise); the sound you hear in the preview is the file
  you get.
- An interrupted recording (crash, closing the app) is recovered at the next launch and announced.
- The app warns you when the recording is saturated, as it already does for a muted microphone.

**Checker and audio**

- Stereo sounds whose channels cancel out in mono are flagged in the generation report, the level indicator, the
  checker and the sending summary; when it is safe, the sound is folded to mono automatically, and the checker offers
  the same fix.
- Each Undo or Redo in the tree and the graph now shows what it undid or redid in a notification.

### Changed

- All sound playback in the app goes through a native audio engine: one sound at a time, a faster response of the
  play button, no large file loaded in memory, and waveforms of long sounds that appear much faster.
- Sounds created by the app are saved as 16-bit FLAC; a sound imported from YouTube keeps its original quality;
  Piper voices are saved losslessly. The same audio formats, AAC and Opus included, are accepted everywhere.
- Faster: regenerating a pack only re-encodes the sounds that changed, sound analysis is faster, and sending a project
  to the Lunii no longer re-decodes the sounds that were just written.
- Notifications follow the same rules everywhere (four severities, a scrolling stack above the bottom bar, automatic
  closing); errors no longer show raw technical details.
- Checker: a fix the app makes by itself is labelled "Automatic fix" instead of a warning, "assisted" becomes "to
  rename", and the audio fix works for .webm, .ogg, .flac and .m4a sounds.
- Very short sounds (under 0.4 s once their silences are removed, such as menu effects) are measured on their own
  duration instead of being boosted and crushed by the limiter.
- Stereo sounds are folded to mono the same way for packs, sending to the Lunii and the checker; some stereo sounds
  (MP3, AAC, Opus) sound slightly quieter when harmonization is off.
- MP3 files made of several joined files, damaged or carrying unusual end tags are converted instead of being copied
  as they are; an old Layer II MP3 is converted; a sound with several audio tracks uses the first one.
- Media library: a sound used by a montage no longer appears in "Unused"; sounds added only to the library are copied
  into the project like those of the tree.
- Linux AppImage: the bundled 7-Zip and Piper libraries are shipped unmodified.
- macOS 13.3 or later is now required (Apple Silicon).

### Fixed

**Audio workshop**

- Audio files are released as soon as the workshop closes, so you can rename, move or delete them straight away.
- Fades and waveforms no longer disappear, and the playhead no longer jumps back after fast forward or rewind with the
  arrow keys.
- A cut or a clip in the middle of a fade keeps the fade; a short effect at the very start of a sound is no longer
  clipped by harmonization.
- When a montage cannot be reopened because a source is gone, the banner names the missing file(s).
- MP3 files ending with an APE tag (MP3Gain) open like they do when generating a pack; errors no longer show the raw
  output of ffmpeg.
- Display fixes: light theme gutters, the montage name, the track layout at 1280×720, the focus ring and the dark
  zoom slider.

**Lunii**

- A project reopened without changes shows "Up to date on the Lunii"; the first click on "Send to Lunii" or "Create
  the audiobook" is no longer lost after visiting another window.
- After the computer sleeps, playback no longer needs two clicks: the audio output is reopened once by itself.
- Lunii status chip: "to check" is no longer cut off by a long name, with full names in the tooltip.
- After an interruption, an update that was hiding a story completes instead of blocking the Lunii, and a read error no
  longer discards the only good copy.

**Media library, microphone and packs**

- Audio playback after sleep, the first preview of a sound and the first play no longer stay silent.
- The library stays smooth with many long sounds.
- A sound that cannot be found on disk shows the "Not found" badge, and checking library sounds no longer holds back
  pack generation, validation or saves (an unplugged external disk included).
- A pending microphone preview is no longer renamed to a recovered take after a reload (symbolic-link folders on
  macOS and Fedora Atomic, different letter case on Windows); it is no longer taken for an interrupted take when the
  project is saved on Windows; 24-bit and 64-bit sound cards are accepted and reserved Windows names are refused.
- Pack aggregator: sizes (each pack, the total and the generated pack) are shown again.
- The pack fixed by the checker always has a real name; the checker no longer creates saturation on already loud
  sounds and no longer reports the source as clipped by mistake; a single line saying the sound can't be
  measured replaces seven false ones when ffmpeg fails.
- A sound whose level cannot be measured no longer blocks generation: it is kept with a yellow warning.
- Graph: "Make it an ending" unblocks the Start Screen in one click.
- An old project whose menu ending destination is empty generates as the tree displays it.
- Keyboard shortcuts report a conflict on an AZERTY keyboard when two commands answer to the same key.
- macOS: the app no longer depends at startup on audio functions introduced with macOS 14.2.
- Errors name a missing source or a refused access in the app's language instead of showing raw technical details.

## [0.9.14-beta.2] - 2026-12-06

Second Windows beta of 0.9.14 with broader Lunii V2 support and smoother audio editing. Please report bugs on Discord.

### Added

- All Lunii V2 devices are supported, whatever their firmware version.
- Unified notifications: all notifications in the app follow the same rules.

### Fixed

- Audio files are released as soon as the audio workshop closes, so you can rename, move or delete them straight away.
- The pack aggregator shows sizes again: each pack, the total and the generated pack.
- Audio workshop: fades and waveforms no longer disappear, and the playhead no longer jumps back after fast forward
  or rewind with the arrow keys.
- Graph: “Make it an ending” unblocks the Start Screen in one click, with no need to fix the Home button by hand.

## [0.9.14-beta.1] - 2026-11-29

Windows beta of 0.9.14: a native audio engine for recording and playback, an audio workshop that replaces the old
audio editor, and Lunii V2 support. Please report bugs on Discord.

### Added

- Native audio engine for recording and playback across the app, with noise cleaning built into recording.
- Audio workshop: multi-track editing, fades, a cutting tool, insert a block before or after another, cut and
  paste blocks. It replaces the old audio editor, splitter and assembler, including in the pack aggregator.
- Stereo sounds whose channels cancel out in mono are flagged, and fixed automatically when the fix is safe.
- Lunii V2 (firmware 2.x): Story Studio can now send, remove, reorder, hide and name stories, as on a V3.
  Tested on firmware 2.22. The device's `.md` is never written, a story prepared for another Lunii is
  never copied, and a story without any image is refused.

### Fixed

- A connected Lunii V2 (firmware 2.x) is now recognized as such, with its software version, instead of being
  described as having damaged or unknown information.
- Lunii V2: your creations now show their first screen and can be brought back into the Catalogue, including
  stories made by other tools whose media files are not named in hexadecimal. Official stories are still
  never read.

## [0.9.13] - 2026-11-16

Story Studio 0.9.13 is a quick follow-up to 0.9.12: it fixes saving a new project and adds night mode to the
Graph Editor.

### Added

- Graph Editor: the audiobook details can now turn on the Lunii night mode for the pack.

### Fixed

- The "What's new" window now opens on first launch even when the Catalogue is your start screen.
- Saving a new project for the first time no longer fails with an error about the project folder when an older
  untitled project already exists. This affected every editor since 0.9.12.

## [0.9.12] - 2026-11-15

Story Studio 0.9.12 is mostly a fixes release. A pack made by the Menu Editor now reopens in that same
editor exactly as you built it, imports from the Home screen land where they should, the catalogue stops
re-reading everything, and the pack checker and many editors are more accurate.

### Added

- Packs generated by the Menu Editor or the Simple Editor now carry their "recipe"
  (`storystudio-recipe.json`, ignored by the Lunii, STUdio and Lunii.QT). "Edit an audiobook" reopens them in the
  same editor, identical to what you built: tree, settings, names, colours, and any later change to the
  pack's title, UUID, sound or screen name. A pack whose structure was changed elsewhere goes through the
  usual import.

### Fixed

- A pack generated with end messages (personal or global) now reopens in the Menu Editor, and the night
  mode option is kept even without a global sound.
- Importing a podcast or a YouTube video from the Home screen opens the Menu Editor with its stories and
  media. A YouTube channel with a custom address (`youtube.com/<name>`) can now be followed.
- Preferences > Catalogue: a "Force re-analysis of all packs" button.
- A catalogue card whose pack cannot be found shows its last known location, and a selection of such cards
  offers "Remove from the catalogue".
- The simulator left open while you edit tells you the project changed since the listening started and
  offers "Restart".
- The catalogue only re-reads new or modified packs on a scan or on ↺, no longer runs a full scan the first
  time it is opened each session, and groups several added folders into a single scan. Covers now appear in
  waves during the first scan.
- A story from an official pack keeps a neutral thumbnail until its official cover is downloaded (with your
  consent), instead of opening the pack.
- A pack that is already an MP3 in the right format is sent to the Lunii and exported without its ID3 tags
  and without re-encoding, in both editors.
- The "Project" menu of the editors only offers actions on the current project; `Ctrl+O` and `Ctrl+Shift+P`
  still open a project or a pack.
- Preferences > Catalogue: "Catalogue location" becomes "Catalogue data folder", with a note that packs stay
  in your working folders.
- The Preferences table of contents highlights the section you are scrolling through, one entry at a time.
- Pack checker: several structure errors are now each listed (on screen and in the HTML export), the default
  age is read from the start of the title, the corrected ZIP takes exactly the name shown in the preview, and
  the metadata window no longer invents an age, drops the file extension and keeps a name that is already valid.
- Pack checker report: the screen and the HTML export give the same counts; each line shows the name and role
  of its own screen, the story count matches the catalogue and an end message is no longer counted as a story;
  an automatic correction is no longer shown as "Error"; a missing title is counted only once; the metadata
  window says why the age is missing and shows the chosen folder.
- Pack checker: the volume of a sound is fixed with the same rule as the editors, in a single pass; a sound
  that will stay a little quiet is announced from the first analysis.
- Assembling packs: the choice between the Menu Editor and direct generation comes at step 2, and the Menu
  Editor opens right away without asking for a sound or an image; packs can be reordered by drag and drop;
  "Generate the pack" generates directly after you choose a folder; the useless "Apply" button is gone.
- An imported podcast or YouTube episode takes the episode's title (apostrophes and punctuation kept) in the
  Menu Editor, and typing a name in the inspector is now a single "Undo" step per field.
- Editing the audio of a sound used by another screen writes a new file for the edited screen; the other
  screen keeps its sound.
- The ComfyUI image queue starts empty at each launch and each project change.
- Safety versions of a project are counted per project (`Tales.v2.mbah` no longer pushes out the versions of
  `Tales.mbah`).
- Assembling packs from the Home screen works again for both destinations. After OK on a pack with several
  stories, the wheel offers all of them again and Home goes back to the assembly menu. A ZIP made with
  Windows `Compress-Archive` can be assembled, and a Menu Editor project with a ZIP pack saves again.
- A folder set as an end destination now works: its stories move on to it by themselves after their sound
  instead of staying stuck.
- Story end messages behave as the editor announces: a story's personal end message plays without waiting
  for OK, the global message also plays after an imported story without a title screen, and a single story
  no longer offers "Next story" after its end message or for Home.
- The diagram hides the "End message" node like the tree when "Chain automatically" is on.
- A YouTube video imported on its own (`youtube.com/watch?v=…`) imports again (also affected 0.9.11).
- Pack checker: a ZIP made with Windows `Compress-Archive` no longer shows all its media as unreadable (pack
  import too); `.7z`, folder and wrapped-ZIP packs are no longer reported as "name to fix" by mistake;
  fixing the volume of a quiet sound with fades also rebuilds edges the gain would make too short; an ID3 tag
  containing "Audio:" no longer breaks an MP3.
- Packs of 3, 7, 11… resources are no longer wrongly refused at preview and import.
- Lunii: a send of several stories, or one in the queue, no longer fails when the catalogue changes during
  the copy; an unreadable `device.json` is set aside instead of blocking removals; a failure on the device
  says "The Lunii could not be modified" instead of the send message; the repair preview no longer offers to
  repair a healthy list.
- Catalogue: a renamed or moved pack keeps its copy, favourites and data without leaving a "Not found"
  duplicate; "Send to the Lunii" is no longer offered for an unavailable pack; right-click on a multiple
  selection opens a menu for the selection; "Remove from the catalogue" no longer appears for packs that are
  present or on an unplugged disk; replacing the cover linked to a `.mbah` project refreshes its thumbnail;
  the "catalogue changed while loading" warning no longer appears during the first scan; a cover that is
  briefly unreachable during a big scan is retried instead of staying "Unreadable".
- Catalogue: official covers start downloading before the 7z archives are read, so they arrive during a long
  scan instead of only at its end, and a card waiting for its official cover now says so ("Fetching cover…").
- Crash recovery: an unsaved project is still offered at the Home screen even after more than 24 hours, and
  its media are no longer deleted at startup.
- Media: the cover extracted from an MP3 is copied into the project, and an episode whose copy to the project
  fails (full disk) is counted as failed instead of reported as successful then deleted.
- With the "working location for new projects" option, the automatic `sauvegardes/<name>_<date>.mbah` copy is
  removed once the project is saved or after "Quit without saving".
- Menu Editor: saving or opening another project during "Generate the pack" no longer makes the generation
  fail; a duplicated or copy-pasted folder keeps its inner navigation; "Cut" on a shared sound or image only
  removes it from its original field.
- Graph Editor: "Missing media" only lists and relinks media used by a Screen, and an old replaced media no
  longer stops the others from being relinked.
- An audio track longer than 19 minutes no longer has its end cut off in the Graph Editor.
- "Edit an audiobook" offers the choice of editor for a pack the Menu Editor can open, even when a project is
  open in the Graph Editor (it used to go to the Graph Editor without asking).
- Adding the first media to a project only creates the folder of its category, instead of five folders of which
  four stayed empty.
- The app no longer writes to its log every 5 minutes with no project open, and the catalogue watcher no
  longer re-reads its database every 200 ms at rest.

---

## [0.9.11] - 2026-11-08

Story Studio 0.9.11 is mostly about reliability. Lunii operations now wait
their turn instead of being refused, sound level problems are flagged as soon
as you add a sound, and a lot of small problems in the Lunii panel, the
catalogue and the editors are fixed.

### Added

- Lunii operations (send, retrieve, remove, reorder) now queue up instead of
  being refused while the device is busy. Pending sends appear greyed out at
  their place in the list, pending removals are struck through, pending moves
  can be cancelled with a cross, and the collapsed panel shows a counter.
- At the end of a queue, a single summary lists what was done, what failed,
  what was not started and which removals were cancelled. It is available under
  "to see", at the top right.
- When you add a sound that will be heavily boosted, is nearly silent or is
  completely silent, an amber marker in the sound bar warns you right away, in
  the same words as the generation report. It can be turned off in
  Preferences > Projects and media.
- Optional notice when a new Story Studio version is published on GitHub. You
  are asked once at first launch and can change your choice in
  Preferences > Interface. At most one check per day and one notice per
  version; nothing is downloaded or installed automatically.
- Closing the app during a Lunii operation now lets you wait for it to finish
  or stay in the app. Story Studio asks right away whether to save your project, then
  closes by itself once the operation is finished, and asks again if the
  project changed in the meantime.
- Incomplete stories left on the Lunii outside the list (for example after an
  interrupted send) are shown in an "Incomplete stories" banner with a Delete
  button and a confirmation.
- When a pack becomes a project, its empty title, age, author and description
  are filled in from its catalogue card, as well as its thumbnail if the pack
  has none.
- Importing a podcast or playlist that the project already follows fills in
  its link and shows "Already followed for this project".

### Changed

- A Lunii failure (no space left, write error, device unplugged…) is now told
  apart from a problem with one audiobook. A grouped send stops at the first
  device failure and the remaining audiobooks are marked "Not started".
- A Lunii that stops responding stops the queue (after 10 minutes without any
  sign of activity during a send), with a "not responding" notice one minute
  before.
- Ejecting during a queue asks whether to let it finish or cancel the rest;
  the operation in progress is never interrupted. When ejecting cannot
  complete, Story Studio suggests unplugging the device.
- A story is shown with the name of its catalogue card everywhere in the Lunii
  panel, the queue and the summaries, official titles included.
- Retrieved audiobooks are saved with a readable name in a dedicated folder of
  your workspace. This folder appears greyed out in the catalogue folders and
  cannot be removed while it contains audiobooks. Earlier retrievals stay where
  they are.
- Both editors now use the same rules when a pack becomes a project: the pack
  title, or else the file name, is used as the title (no more "Imported pack"),
  the age stays empty when unknown instead of an invented "3+", and the version
  is kept as is. The age chip can be deselected.
- A silent sound no longer blocks generation in the Menu Editor; an amber
  notice explains that the Lunii will play nothing at that point, as in the
  Graph Editor. A quiet but audible sound is boosted.
- Catalogue search no longer opens a drop-down list: the grid filters as you
  type and Esc clears the field.
- The catalogue no longer suggests folders to add, after generation or
  otherwise: you choose your sources. Only the first workspace folder is added
  automatically.
- New episodes of followed sources are announced on every screen, catalogue
  included. Subscriptions are managed in Preferences > Media subscriptions,
  which replaces the "Notifications" button. At startup, a single new episode
  appears as a regular notification with "Open"; several show a reminder that
  opens Preferences.
- Leading and trailing silences of a pack are set with an on/off switch.
- Import notices from the Graph Editor appear in the shared notification area,
  stacked with the other notifications.
- Trash confirmation on a catalogue card stays next to its icons, with short
  labels.
- Lunii dialogs use the standard width, and the duplicate "…" menu was removed
  from the Lunii header.
- Shadows are stronger in the dark theme, so menus and popovers stand out from
  the surface below.

### Fixed

- Unplugging the Lunii during several operations now produces one complete
  summary instead of three separate cards; a single interrupted send keeps its
  own card.
- Sending from the catalogue a project that was never exported now works: the
  project keeps or receives a single identity, saved in the project.
- Sending an incomplete project from the catalogue shows how many files are
  missing, with an "Open project" button, instead of a long list of system
  errors.
- A pack can now be dropped below the last item of the Lunii list.
- The Lunii story counter now uses the singular when there is one story.
- Media relinking no longer undoes files that were already relinked; the
  result is locked during the search and an incomplete search is reported.
- An emptied source folder is no longer reported as an unavailable volume; its
  audiobooks are shown as missing from their last known location.
- A project's chosen cover now takes precedence over the cover of a ZIP of the
  same pack, and a cover that cannot be found is ignored.
- The generation report names after-playback sounds after their story and step
  instead of internal identifiers, and gives unnamed screens a readable label.
- `Ctrl+F` now focuses the catalogue search.
- Dialogs, including the new version question, are centred again.
- The "Tags" filter shows a message instead of an empty box when there are no
  tags.

---

## [0.9.10] - 2026-11-02

Story Studio 0.9.10 introduces a local audiobook catalogue, direct Lunii management,
and an interface available in French, English and Italian.

### Added

- Browse sources in a local catalogue, search and filter audiobooks, edit their
  details, organize favorites and tags. Assemble audiobooks
  and back up or restore catalogue data.
- Connect a Lunii to browse its contents, send audiobooks, retrieve
  them into the catalogue, remove them or restore items to the device list, and
  safely eject the device.
- Optionally retrieve official Lunii titles and covers with your consent.
- Follow podcast and YouTube sources to find new content.
- Added English and Italian interfaces, translated and reviewed with AI.

### Changed

- Adjust catalogue thumbnail density and switch between grid and list views.
- Keep cards for missing audiobooks and reconnect them when they return.
- Improved graph workspace organization and audio settings during device sends.

### Fixed

- Made the simulator advance more reliably after short sounds.
- Improved media checks during import so a verification timeout does not mark
  media as missing.
- Improved send progress after returning home and cancellation during media
  preparation for a send; protected catalogue cards during concurrent operations.

---

## [0.9.9] - 2026-10-03

Story Studio v0.9.9 introduces the Graph Editor for branching stories and quizzes,
and makes ZIP generation, imports and saving more reliable.

### Added

- Added a Graph Editor for branching stories, quizzes and shared paths, with
  screens, choice lists, editable connections, clipboard tools and automatic layout.
- Added a way to continue a menu project in the Graph Editor by creating a
  separate copy, with a navigation fidelity check and the original project preserved.
- Added a pack selector for archives containing several packs, and a choice of
  editor when an imported pack supports both.

### Changed

- Renamed the Free Editor to Menu Editor. Both editors share media tools,
  simulation, the render queue and ZIP generation checks.
- Added blocking checks for pack structure, identity and media in both editors,
  followed by a review of the generated ZIP.
- Moved the catalogue thumbnail into pack metadata, with the entry image used
  when no custom thumbnail is selected.
- Added a short Graph Editor guide and updated the import and ZIP generation documentation.
- Included third-party notices and license texts for Cytoscape.js, Deno and
  the generated Rolldown runtime helpers.

### Fixed

- Preserved the chosen pack UUID during ZIP generation instead of generating a new one.
- Improved YouTube imports with automatic Deno setup, more robust importing
  and corrected language selection.
- Fixed imported nested choices, end messages and automatic transitions.
- Restored pack generation in the Simplified Editor and audio harmonization.
- Fixed simulator controls, random choices and return paths. The simulator now
  preserves its window size and position.
- Fixed save and session recovery issues, audio previews and repeated microphone
  recordings overwriting earlier takes with the same name.

---

## [0.9.8] - 2026-08-26

Story Studio v0.9.8 introduces the complete public user documentation and
polishes project navigation, imports and recovery before release.

### Added

- Added a structured French user guide built with Astro Starlight, with local
  Pagefind search, deep links from the landing page and the application, and
  coverage of project structure, media workflows, export and integrations.
- Added selectable audio languages to YouTube imports when several tracks are
  available.
- Added an explicit shared limit of 61 nested folders, enforced consistently
  by the editor, project loading, simulation and native generation.

### Changed

- Preserved folder choice controls when a single root folder contains several
  entries, while keeping linear one-entry folders automatic.
- Wrapped simulator wheel navigation and clarified custom ending indicators in
  the project tree.
- Expanded and refreshed user-facing screenshots, examples and navigation
  explanations across the landing page and documentation.

### Fixed

- Fixed recovered-session media promotion so restored projects retain their
  managed files when they are saved.
- Fixed Home navigation from story titles and aligned the simulator with the
  generated pack behavior.
- Fixed simple-story titles containing spaces and aligned the displayed
  ComfyUI startup timeout with the actual three-minute wait.

---

## [0.9.7] - 2026-08-13

Story Studio v0.9.7 expands local voice generation, improves compatibility
with community packs and makes long-running import, checking and simulation
workflows safer and more predictable.

### Added

- Added a language-aware Piper catalogue for French, British English,
  American English and Italian, with per-language defaults and nine
  integrity-pinned voices.
- Added optional leading and trailing silence corrections to the community
  pack checker, with clearer issue classification and correction summaries.
- Added an explicit override for audio harmonization warnings when the user
  chooses to apply the compatible corrections anyway.

### Changed

- Extended imported-pack discovery and reconstruction to support more wrapper
  folders, source trees and community-pack layouts without weakening path
  validation or native navigation fidelity.
- Improved the checker audio pipeline, correction reporting and export flow
  for quiet, near-muted and differently encoded assets.
- Invalidated stale asynchronous results when an edit-pack operation or
  simulator media request is replaced, closed or restarted.
- Expanded regression preflight reporting so optional private pack and tool
  suites are listed honestly without exposing their paths or fixture values.

### Fixed

- Fixed navigation reconstruction for packs contained in an extra wrapper
  directory and for nested imported source layouts.
- Fixed correction counts, silence status and near-mute measurements displayed
  by the community pack checker.
- Fixed filesystem pack assets escaping their selected source root through
  unsafe paths, traversal or cache reuse.
- Fixed temporary checker workspaces and imported-pack caches being shared or
  reused beyond the operation that created them.
### Platform notes

- Supported targets remain Windows x64, Linux x86_64 and macOS Apple Silicon.
- macOS builds remain ad-hoc signed and not notarized; Gatekeeper may require
  an explicit first launch.
---

## [0.9.6] - 2026-07-30

Story Studio v0.9.6 brings the complete desktop editor to Linux x86_64 and
macOS Apple Silicon while preserving the existing Windows x64 experience.

### Added

- Added native Linux packages for AppImage, Debian/Ubuntu and Fedora, plus a
  macOS Apple Silicon app and DMG alongside the existing Windows installers.
- Added bundled, integrity-pinned FFmpeg and 7-Zip tools for every supported
  platform, so interactive shell configuration is not required.
- Added reproducible native Piper 1.6 runtimes for Windows x64, Linux x86_64
  and macOS Apple Silicon, with their source provenance and license notices.
- Added XTTS support on Linux in CPU-only mode.

### Changed

- Ported filesystem permissions, cache locations, process launchers and
  external-tool resolution to Windows, Linux and macOS boundaries.
- Hardened downloads, archive extraction, generated-pack publication and
  user-selected path handling across desktop filesystems.
- Unified local audio playback through Web Audio and Tauri asset streaming for
  consistent FLAC and preview behavior across desktop webviews.
- Improved image filters, hidden asset handling and diagram pinch gestures
  across WebView2, WebKitGTK and WebKit.

### Fixed

- Fixed Fedora startup, taskbar identity and packaging regressions.
- Fixed imported end-message destinations and preserved story names during
  pack import.
- Fixed frontend-visible temporary files on macOS and Linux by keeping them in
  application-owned cache locations.
- Fixed media-removal and pack-start wording so destructive actions and
  navigation destinations are explicit.

### Platform notes

- macOS builds target Apple Silicon only, are ad-hoc signed and are not
  notarized; Gatekeeper may require an explicit first launch.
- XTTS was not installed or manually validated on macOS. ComfyUI was manually
  validated on Windows only; manual Linux and macOS ComfyUI tests were not run.

---

## [0.9.5] - 2026-07-25

### Fixed

- Restored authoring import compatibility for Story Studio 0.9.3 packs whose
  global next-story end message returns the final story of nested folders to
  the main menu.

---

## [0.9.4] - 2026-07-21

Story Studio v0.9.4 introduces a unified and customizable editing workspace,
a clearer level-based diagram, reusable media workflows and stronger
end-of-story fidelity across imported packs, simulation and generation.

### Added

- Added a unified workspace combining the project tree, node settings and
  diagram in three independently visible, resizable and reorderable panels.
  Panel order, visibility and preferred widths are preserved between sessions.
- Added a permanent level-based diagram with collapsible story groups,
  selectable navigation relationships, pinned return paths, branch focus,
  breadcrumbs and improved trackpad zoom.
- Added contextual audio tools from the tree and diagram. Audio can be opened
  directly in the splitter or assembly tool, and compatible consecutive stories
  can be replaced atomically by their assembled result.
- Added image editing directly from the Media explorer. Edited images are saved
  as durable, non-destructive derivatives that can be reused in several project
  fields.
- Added explicit silent selection screens for stories that intentionally have
  no title audio, while continuing to reject accidentally missing audio.
- Added inline tree-node renaming and shared color filters in the tree and
  diagram searches.
- Added advanced import and audio settings, including optional recovery from
  unsupported packs and configurable leading/trailing silence durations.
- Added a three-state playback control for global end messages, including
  imported mixed states, one-step normalization to automatic or OK-confirmed
  playback, and matching behavior in project simulation and generated packs.

### Changed

- Turned the Media explorer into a durable project catalogue. Removing a story,
  folder or media assignment now preserves its files in Media; permanent disk
  deletion is centralized there and remains blocked while a file is in use.
- Unified end-of-story presentation around three explicit states: the pack
  message, a local ending, or no end message. Editors, diagrams, navigation
  summaries and simulators now consume the same effective classification.
- Reworked compact story groups and return paths so large, deeply nested packs
  remain readable without hiding their effective destinations.
- Improved synchronization between the tree, diagram, settings and simulator,
  including multi-selection, external selections and configured end-message
  routes.
- Improved YouTube imports with pagination, clearer selection wording and
  natural ordering for numbered channel series.
- Displayed audio durations without requiring playback first, simplified
  microphone recording and clarified contextual assembly and multi-selection
  destinations.
- Reduced initial frontend loading work, split large application areas into
  focused modules and expanded CI with version consistency, lint and pure
  JavaScript test checks.

### Fixed

- Fixed Home, OK, `next_story`, local-ending and global-ending navigation
  differences between Rust generation, the JavaScript mirror, ProjectSimulator
  and ZipSimulator.
- Fixed multi-node moves so parent/child selections remain hierarchical and
  each operation produces one coherent undo step.
- Fixed selection desynchronization between the tree, diagram, validation
  actions and simulator.
- Fixed recovery snapshot races, shortcut migration, temporary audio-preview
  cleanup and out-of-order preview generation.
- Fixed persistence and transfer of standalone media, contextual audio results
  and edited-image metadata across saves, recovery sessions and workspace
  promotion.
- Fixed imported pack UUID handling, media search normalization, generated-image
  thumbnail alignment, narrow-panel layouts and pack-silence option sizing.

---

## [0.9.3] - 2026-07-03

Story Studio v0.9.3 adds an assisted workflow layer on top of the existing
editor: a redesigned home screen, guided import/generation funnels, ephemeral
sessions, zero-config local voice generation, YouTube import and stronger
imported-pack fidelity.

### Added

- Added a redesigned home screen centered on guided workflows: edit an existing
  pack, create from a podcast, create from YouTube, aggregate packs and
  check/correct a community pack.
- Added a reusable funnel chassis with shared modal layout, stepper, drop zones,
  tool buttons, generation progress and final states.
- Added ephemeral project sessions so new work can start without choosing a
  `.mbah` file first, with optional save prompts, crash recovery snapshots and
  cleanup of temporary workspaces.
- Added Piper as the default zero-config local TTS backend, with automatic
  runtime provisioning of the engine and French voices.
- Added YouTube import through runtime-downloaded `yt-dlp`, including video,
  playlist and channel listing, thumbnail import and editor insertion.
- Added a generative aggregate-packs funnel that builds a new pack directly from
  several ZIP/7z packs without opening the full editor.
- Added shared reference entries for imported branching graphs, including tree,
  editor, diagram, simulator, validation and native export support.
- Added a canonical fidelity judge and baseline coverage for imported packs.
- Added a session-media triage step before cleaning up ephemeral sessions, so
  unused generated/imported media can be kept or discarded intentionally.

### Changed

- Reworked imported pack projection around native graph classification, shared
  entries and canonical fidelity checks; complex packs that cannot be edited
  safely are kept out of the editable path.
- Improved the edit-existing-pack flow with dry-run editability checks, folder
  pack conversion, metadata prefill and suggested version bumps at generation.
- Moved the community pack checker out of Preferences into its own guided
  home-screen tool and refined the correction flow.
- Enabled autosave by default for saved projects while keeping explicit user
  opt-outs, and skipped empty simple-mode recovery snapshots.
- Improved audio handling for generated and corrected packs, including silence
  alignment with official packs and clearer generation controls.
- Simplified generation and options UI, tightened funnel sizing and refreshed
  French wording around save states, placeholders, checker messages and labels.
- Added ESLint and Knip configuration, then removed stale JS/Rust helpers,
  duplicated hooks and obsolete native graph fallback code.

### Fixed

- Fixed imported aggregate handling, duplicate imported entry names and imported
  pack UUID/name recovery.
- Fixed several navigation edge cases around refs, implicit Home playback,
  root/virtual after-play returns, generated navigation badges and simulator
  end-node selection.
- Fixed global shortcuts leaking through modals, inline overlays and dialogs.
- Fixed ephemeral promotion failure handling, tag-only media triage and transfer
  copy reuse.
- Fixed compact editor layouts, after-play controls, diagram return rails, tree
  panel minimum width and pack-checker stale styles.
- Fixed post-recording deletion, render queue close controls, archive labels,
  Piper feedback and remaining import notice wording.

---

## [0.9.2] - 2026-06-18

Story Studio v0.9.2 focuses on making pack preparation easier to understand:
community pack checking, a cleaner audio pipeline, podcast import, audio
splitting and a complete UI redesign around clearer navigation and actions.

### Added

- Added a community pack checker/corrector for ZIP packs, with analysis for
  structure, navigation, metadata, images, audio loudness, edge silences and
  saturated sources.
- Added an HTML export for community pack checker reports.
- Added dedicated checker states for audio that is already saturated at the
  source, with a clear "not correctable" warning instead of pretending the
  distortion can be repaired automatically.
- Added podcast RSS import so episodes can be brought into a project more
  directly.
- Added an audio splitter to cut an audio file before using it in a story,
  menu, assembly or generated pack.
- Added launcher buttons to open project and ZIP simulation more directly.
- Added navigation rails and clearer diagram path highlighting so users can
  better understand where they are and how stories return or chain together.
- Added image level controls and conversion for Lunii-unsupported image
  formats.

### Changed

- Redesigned the application UI for better comprehension, including the app
  chrome, toolbar, project/generation/options popovers, buttons, dialog actions,
  light theme, validation states and editor layouts.
- Reworked audio preparation around a `-14 LUFS` target, static gain,
  peak limiting at `-2 dBFS`, and shared rules between the checker and native
  generator. `loudnorm` is no longer used as the final correction path.
- Kept working audio in FLAC until final export to avoid repeated lossy MP3
  compression during edits and replacements.
- Normalized leading and trailing silence by measuring each file first, then
  setting clean edge silence to about `0.5 s` instead of blindly adding silence.
- Made pack loudness correction and silence correction independent, so fixing
  one no longer unexpectedly changes the other.
- Improved the tree workflow with toolbar search, steadier folder drag/drop,
  multi-selection expand/collapse and clearer display options.
- Improved missing-media relinking, audio replacement in place, edited audio
  preview refresh and reuse of original audio sources after editing.
- Refined the AI queue, home screen actions and audio trim controls.
- Removed obsolete global selection options and simplified pack metadata copy.

### Fixed

- Fixed legacy workspace media path handling.
- Fixed project naming when unpacking ZIP packs.
- Fixed thumbnail export so generated thumbnails are forced to PNG.
- Fixed end-node deletion and confirmation edge cases.
- Fixed duplicate native tooltips and the audio original restore workflow.
- Fixed autoplay preview behavior to match generated packs more closely.
- Fixed compact layouts for audio controls, root menus, dialogs, popovers and
  central editor panels.
- Fixed several navigation, validation, keyboard shortcut, media explorer and
  generated pack edge cases discovered during the 0.9.2 redesign.

---

## [0.9.1] - 2026-06-01

Story Studio v0.9.1 is a maintenance and architecture release focused on
making the project easier to understand, test and extend after the first public
beta releases.

### Changed

- Reorganized the native Rust pack generation engine into smaller, focused
  modules for assets, document building, stage writing, returns, night mode and
  imported ZIP handling.
- Split pack import, project file operations, ComfyUI services and audio edit
  workflows into clearer service boundaries.
- Simplified the project model around `rootEntries`: legacy `rootItems` and
  `menus` are migrated on load but are no longer saved or sent to Rust.
- Replaced native frontend error/confirmation dialogs with the shared Story
  Studio dialog and aligned frontend log event names on `module:action`.
- Shared frontend tree operations between the tree panel and diagram views, and
  extracted several large UI/audio/image editor areas into smaller helpers and
  hooks.
- Improved diagram navigation readability with highlighted return paths, clearer
  route labels/icons and a resizable settings panel.
- Improved tree return badges with clearer default/override states, better
  spacing, route arrows and dedicated visibility controls.
- Improved tree badge, simulator, image editor, media explorer and audio editor
  behavior discovered during the architecture cleanup.

### Added

- Added `npm run convert:legacy-project` to convert older `.mbah` files to the
  current rootEntries-only project shape, with overwrite protection by default.
- Added synthetic Rust round-trip coverage for generated packs, night-mode packs
  and imported native graphs.
- Added local audit scripts for dead code and import cleanup.
- Added recent-project thumbnails on the home screen.
- Added streamed generation logs and cancel support for the render queue.

### Fixed

- Prevented `scoped_label_id` collisions for entries sharing the same first
  eight ID characters.
- Hardened XTTS output filenames and recording names against path-like or
  overly long values.
- Fixed missing-media relinking, imported audio cover extraction, generated
  media drops, image edit metadata, image filter framing and audio waveform sync.
- Fixed several navigation, end-node, import, generated-media, waveform and
  compact-layout edge cases found while validating the reorganized code.

### Performance

- Parallelized native pack asset preprocessing with Rayon so audio conversion
  through FFmpeg, image resizing and imported ZIP preparation can run across
  multiple CPU cores before the final deterministic staging step.
- Lazy-loaded heavy audio and image editor modals, reduced tree drag/drop churn
  and cached tree badge data for smoother large-project editing.

---

## [0.9.0] - 2026-05-22

### Added

- French README and French setup/release documentation for XTTS, ComfyUI and
  release workflows.
- GitHub Pages landing site under `docs/` introducing the project with
  screenshots and feature highlights.
- Configurable keyboard shortcuts, with shortcuts grouped by context so editor,
  tree and audio-editor actions can be tuned independently.
- Diagnostic preferences for beta debugging, including opt-in logs, resolved log
  paths and clearer bug-report guidance.

### Changed

- Replaced the app logo and favicon with SVG assets and regenerated Tauri
  application icons.
- Redesigned navigation badges in the project tree as tinted square icons with
  a unified OKLCH palette and clearer tooltips.
- Renamed multi-selection and end-node editor sections to "Pendant la lecture"
  / "Après la lecture" for a clearer split between active controls and
  post-playback destinations.
- Replaced native dropdowns in every navigation destination field with a custom
  listbox showing Lucide icons (folder, music, play) consistent with the
  project tree, grouped by category and keyboard-accessible.
- Renamed the "Début du pack" destination to "Première entrée du pack" to match
  what the firmware actually navigates to.
- Each navigation dropdown now shows the resolved destination inline
  (e.g. `↳ Quelle histoire... (premier élément du pack)`) so users see where a
  default or contextual setting actually leads.
- The story editor's "Après la lecture" card now chains a second pill showing
  the destination reached after the end-node bridge
  (`Passe par le nœud de fin du pack → Exemple d'histoire`).
- Separated the project name (local identity used for file prefixes, window
  title and the `.mbah` filename) from the published pack name (community
  convention with age, title, author, version, producer, bonus). The pack
  card in the central panel has been removed; pack metadata is now edited
  through a dedicated modal opened from the title bar or the toolbar split
  button. Existing projects are migrated automatically on load — the legacy
  free-text pack name is parsed into structured fields or preserved as a
  legacy export name.
- Refactored the title bar into a breadcrumb (Story Studio › project name ›
  pack title) with a clickable pack recap that opens the metadata modal, a
  save indicator, and consistent project tooltips on every element.
- Replaced the central "Générer le pack" CTA with a split button in the
  toolbar offering "Generate now", "Edit metadata…" and "Open export folder".
- File prefixes for imported media, recordings, XTTS output, ComfyUI output
  and audio assemblies now derive from the project name (short and stable)
  instead of the full conventional pack name, producing shorter and more
  identifiable filenames.
- Root editor card "Menu Racine" rewords the image section: subtitle adapts
  to the chosen mode ("Affichée sur la Lunii et utilisée comme image de
  catalogue (320×240)" vs "Une image pour la Lunii, une pour les
  catalogues"), and the split slots are renamed "Écran Lunii (320×240)" and
  "Vignette bibliothèque" instead of device-specific labels.
- Replaced the persistent right-side validation panel with a compact toolbar
  validation pill that groups blocking issues and jumps directly to the
  affected node.
- Split validation feedback into blocking errors and items still to complete, so
  the toolbar badge better matches what prevents generation.
- Unified the media explorer search and filter controls for a quieter, more
  consistent library workflow.
- Improved simple-story mode and compact desktop layouts so editor surfaces stay
  usable on smaller windows.
- Clarified the story "Après la lecture" card: controls available during
  playback are separated from end-of-story behavior, automatic end-node routing
  is shown as a generated-pack fact, and optional custom end messages stay in
  advanced settings by default.
- Refreshed the README screenshots with the current pack workspace, story
  editor and pack metadata flows.

### Fixed

- Fixed Rust 1.95 Clippy compatibility for the public CI toolchain.
- Serialized local XTTS and ComfyUI generation queues to avoid launching many
  heavy AI jobs at once and exhausting system memory.
- Fixed Windows audio edit paths after trim/cut operations, made edited audio
  originals visible next to the edited file, and kept those backup files out of
  media scans unless they are explicitly referenced by the project.
- End-of-story node now appears in the tree, diagram and flow views as soon as
  it is added from the context menu, even before its audio is configured.
- Fixed Home navigation badge visibility on stories when an end node is active,
  and removed a misleading per-story badge that mirrored a global setting.
- Preserved the per-pack end-node Home return target when loading packs from
  disk so imported community packs keep their configured night-mode home.
- Allowed pack metadata to specify a version number without requiring an
  author field.
- Simplified empty-state actions in the media explorer.
- Navigation destinations shown in editors and diagrams now reflect the actual
  generated behavior, including the `autoNext` next-story shortcut, contextual
  `next_story` resolution per source story, and the end-node fallback that
  inherits each story's own return target when no global destination is set.
- Project tree badges now focus on direct navigation overrides and hide
  advanced end-flow details such as end messages, end sequences and imported
  end-node returns.
- The story "Accueil" selector once again anchors its default destination with
  an explicit `Réglage par défaut : ...` hint.
- Validation issue selection now closes the toolbar dropdown immediately, and
  its keyboard handling no longer intercepts keys outside the validation menu.
- Bottom-bar tab pills stay hidden while the side panel is open, avoiding
  duplicated navigation controls in constrained layouts.

---

## [0.8.9] - 2026-05-18

Public GitHub release preparation.

- Professional open-source repository metadata: README, contribution guide,
  security policy, release checklist, issue templates and pull request template.
- Simplified public changelog focused on major user-facing features.
- Repository cleanup for public distribution, including ignored local artifacts,
  bundled binary notices and screenshot guidance.

---

## [0.8.8] - 2026-05

Media workspace and editor polish.

- Media manager with grid/list views, metadata columns, tags, usage counters,
  quick preview, sorting, filtering and multi-selection.
- Audio assembly workflow for combining multiple audio files into one MP3.
- Drag and drop from Windows Explorer into the project tree and media library.
- AI generation queue panel for local XTTS and ComfyUI jobs.
- Floating simulator improvements for diagram and editor workflows.
- Tree panel color tags, collapsible folders, descendant counters and refreshed
  vector icons.
- FLAC support in audio pickers, metadata probing and pack generation.

---

## [0.8.7] - 2026-05

Round-trip import/export and advanced audio editing.

- Folder import workflow that creates one story per audio file.
- Persistent pack-name bar with community naming convention support.
- Advanced import support for complex Lunii ZIP graphs and preserved native
  story structures.
- End-of-story prompt editing, including OK/Home controls and multi-step
  playback sequences.
- Native auto-next story generation.
- Audio editor with waveform seeking, trim previews, cuts, fades, zoom and
  keyboard shortcuts.

---

## [0.8.6] - 2026-05

Audio editing and large-pack handling.

- Waveform-based audio trim editor powered by WaveSurfer.
- Lazy audio loading for better performance on large projects.
- Position-aware drag and drop indicators in the story tree.
- Increased archive import limits for very large community packs.
- Automatic image resizing to Lunii-compatible 320x240 assets during export.

---

## [0.8.5] - 2026-05

Search, cleanup and usability tools.

- Structure search with configurable keyboard shortcut.
- Project cleanup tool for detecting unused managed files.
- "Show in Explorer" actions for media fields and tree nodes.
- Optional compact diagram inside the editor panel.
- Image generation dialog improvements, including root cover as reference image.

---

## [0.8.4] - 2026-04

User preferences and interface customization.

- Configurable keyboard shortcuts.
- Light, dark and system theme preference.
- Redesigned home screen with recent projects.
- Richer tooltips and clearer required-media states.
- AI generation panel improvements for generated images and audio.

---

## [0.8.3] - 2026-04

Save system and diagram refinement.

- More reliable project save flow and asset copy handling.
- More compact full-diagram view for larger packs.
- Resizable render queue panel.
- Clearer navigation badges for return targets and end nodes.

---

## [0.8.2] - 2026-04

Security hardening.

- Safer ComfyUI launcher execution.
- ZIP extraction constrained to managed project folders.
- Local-only network validation for XTTS and ComfyUI services.
- Safer validation of generated images, imported ZIPs and bundled tool usage.

---

## [0.8.1] - 2026-04

Open-source groundwork.

- Contribution guide, security policy, issue templates and pull request template.
- Developer command aliases for Tauri workflows.
- README prerequisites and project file documentation.
- Expanded `.gitignore` for local configuration and generated artifacts.

---

## [0.8.0] - 2026-04

Licensing and public distribution preparation.

- MIT license added for the Story Studio source code.
- Third-party notices added for bundled binaries and copied icon assets.
- Initial Tauri filesystem and command security review.

---

## [0.7.9] - 2026-03

Render queue and story endings.

- Background render queue for generating multiple packs sequentially.
- Explicit end-of-story node support in the graph model.
- Audio option to trim leading and trailing silence during export.

---

## [0.7.8] - 2026-02

Editor refinement.

- Broad UX and layout polish across the editor.
- Stability improvements for pack editing workflows.

---

## [0.7.6] - 2026-01

Pack generation reliability.

- Fixed asset role collisions so regenerated packs keep distinct story content.

---

## [0.7.5] - 2026-01

Diagram editing and navigation.

- Full diagram multi-select, group editing, clipboard and context menu support.
- Sequential story navigation with configurable next-story targets.
- Shared tooltip system for richer inline help.

---

## [0.7.4] - 2025-04

Compatibility validation.

- Lunii compatibility validator for checking generated pack structure.
- Audio conversion fixes around bundled ffmpeg workflows.

---

## [0.7.3] - 2025-04

Editor layout polish.

- Unified media panel layout across node editors.
- Streamlined story and menu image controls.
- Refined app chrome and export naming.

---

## [0.7.2] - 2025-04

Performance pass.

- React rendering optimizations for larger projects.
- Faster project indexing and lookup behavior.
- Import path fixes after asset extraction.

---

## [0.7.0] - 2025-04

Navigation workflow.

- Return-target workflow after story playback.
- Full pack flow diagram.
- Background XTTS queue that applies generated voice clips to target fields.

---

## [0.6.0] - 2025-03

Native generation and local AI integrations.

- Native Rust pack engine replacing the previous Studio-Pack-Generator flow.
- Direct `.zip` and `.7z` pack import without Java.
- XTTS voice generation and ComfyUI image generation integrations.
- Copy/cut/paste in the story tree.
- Embedded MP3 cover-art import.

---

## [0.5.1] - 2025-02

Project format refinement.

- Project file extension changed from `.lunii` to `.mbah`.
- More accurate dirty-check behavior before prompting to save.

---

## [0.5.0] - 2025-02

Media creation tools.

- Built-in image editor with crop, pan, zoom and color filters.
- Automatic text-image generation from node names.
- Pack simulator with ZIP support, audio playback and night-mode preview.
- Microphone recording workflow.

---

## [0.4.0] - 2025-01

Tauri desktop foundation.

- Rust/Tauri backend replacing the previous Node.js layer.
- Project store with undo history.
- Real-time validation panel.
- Drag-and-drop story tree reordering.
- Multi-file import for audio and ZIP assets.

---

## [0.3.0] - 2024-12

Initial application.

- Graphical editor for Lunii story packs.
- Simple story and multi-pack project modes.
- Menu, story and ZIP node editing.
- Lunii-compatible ZIP generation through the original generator workflow.
