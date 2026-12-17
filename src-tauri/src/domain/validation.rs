use crate::domain::project::{Project, ProjectEntry};
use crate::domain::project_limits::validate_project_menu_depth;
use crate::native_pack::{
    canonicalize_project, end_home_step_is_active, end_prompt_is_active, end_sequence_is_active,
    global_end_message_is_reached,
};
use crate::services::project_files::{
    validate_existing_file_path_with_label, validate_existing_pack_path,
};
use crate::support::user_message::{codes, MessageLabel, UserMessage};
use std::collections::{HashMap, HashSet};

fn required_file_path<'a>(
    value: Option<&'a str>,
    label: &MessageLabel,
    errors: &mut Vec<String>,
) -> Option<&'a str> {
    match value.map(str::trim).filter(|value| !value.is_empty()) {
        Some(path) => Some(path),
        None => {
            errors.push(
                UserMessage::new(codes::VALIDATION_FIELD_MISSING_MASCULINE)
                    .param("label", label.value())
                    .into_transport(),
            );
            None
        }
    }
}

fn display_label(value: &str, fallback: &MessageLabel) -> MessageLabel {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        fallback.clone()
    } else {
        MessageLabel::data(trimmed)
    }
}

#[derive(Clone, Copy)]
enum FileValidation {
    CheckDisk,
    StructureOnly,
}

impl FileValidation {
    fn checks_disk(self) -> bool {
        matches!(self, FileValidation::CheckDisk)
    }
}

fn validate_story_entry_for_generation(
    entry: &ProjectEntry,
    context: &MessageLabel,
    file_validation: FileValidation,
    errors: &mut Vec<String>,
) {
    let explicit_title_stage = entry.silent_title_stage;
    match entry.entry_type.as_str() {
        "zip" => {
            let zip_label = MessageLabel::new(
                format!("{} : ZIP", context),
                UserMessage::new(codes::LABEL_PROJECT_ZIP).param("context", context.value()),
            );
            if let Some(zip_path) =
                required_file_path(entry.zip_path.as_deref(), &zip_label, errors)
            {
                if file_validation.checks_disk() {
                    if let Err(err) = validate_existing_pack_path(zip_path) {
                        errors.push(err);
                    }
                }
            }
        }
        _ => {
            let story_audio_label = MessageLabel::new(
                format!("{} : audio", context),
                UserMessage::new(codes::LABEL_PROJECT_AUDIO).param("context", context.value()),
            );
            if let Some(audio_path) =
                required_file_path(entry.audio.as_deref(), &story_audio_label, errors)
            {
                if file_validation.checks_disk() {
                    if let Err(err) =
                        validate_existing_file_path_with_label(audio_path, &story_audio_label)
                    {
                        errors.push(err);
                    }
                }
            }
            let item_audio_label = MessageLabel::new(
                format!("{} : audio titre", context),
                UserMessage::new(codes::LABEL_PROJECT_TITLE_AUDIO)
                    .param("context", context.value()),
            );
            if let Some(item_audio) = entry
                .item_audio
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if file_validation.checks_disk() {
                    if let Err(err) =
                        validate_existing_file_path_with_label(item_audio, &item_audio_label)
                    {
                        errors.push(err);
                    }
                }
            } else if !explicit_title_stage {
                errors.push(
                    UserMessage::new(codes::VALIDATION_PROJECT_MISSING_TITLE_AUDIO)
                        .param("item_audio_label", item_audio_label.value())
                        .into_transport(),
                );
            }

            let item_image_label = MessageLabel::new(
                format!("{} : image", context),
                UserMessage::new(codes::LABEL_PROJECT_IMAGE).param("context", context.value()),
            );
            if let Some(item_image) = entry
                .item_image
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if file_validation.checks_disk() {
                    if let Err(err) =
                        validate_existing_file_path_with_label(item_image, &item_image_label)
                    {
                        errors.push(err);
                    }
                }
            } else {
                errors.push(
                    UserMessage::new(codes::VALIDATION_PROJECT_IMAGE_MISSING)
                        .param("item_image_label", item_image_label.value())
                        .into_transport(),
                );
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NavigationTarget<'a> {
    Root,
    CurrentMenu,
    NextStory,
    Menu(&'a str),
    Story(&'a str),
    StoryPlay(&'a str),
    StoryHomeStep(&'a str),
}

struct NavigationValidationContext<'a> {
    menu_ids: &'a HashSet<String>,
    menu_playable_counts: &'a HashMap<String, usize>,
    story_ids: &'a HashSet<String>,
    story_home_step_ids: &'a HashSet<String>,
}

fn decode_navigation_target(target: &str) -> Option<NavigationTarget<'_>> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "root" {
        return Some(NavigationTarget::Root);
    }
    if trimmed == "current_menu" {
        return Some(NavigationTarget::CurrentMenu);
    }
    if trimmed == "next_story" {
        return Some(NavigationTarget::NextStory);
    }
    if let Some(id) = trimmed.strip_prefix("menu:") {
        let id = id.trim();
        return (!id.is_empty()).then_some(NavigationTarget::Menu(id));
    }
    if let Some(id) = trimmed.strip_prefix("story_home_step:") {
        let id = id.trim();
        return (!id.is_empty()).then_some(NavigationTarget::StoryHomeStep(id));
    }
    if let Some(id) = trimmed.strip_prefix("story_play:") {
        let id = id.trim();
        return (!id.is_empty()).then_some(NavigationTarget::StoryPlay(id));
    }
    if let Some(id) = trimmed.strip_prefix("story:") {
        let id = id.trim();
        return (!id.is_empty()).then_some(NavigationTarget::Story(id));
    }
    Some(NavigationTarget::Menu(trimmed))
}

fn validate_navigation_target(
    target: Option<&str>,
    entry_name: &MessageLabel,
    target_label: &MessageLabel,
    graph: &NavigationValidationContext<'_>,
    errors: &mut Vec<String>,
) {
    let Some(decoded) = target.and_then(decode_navigation_target) else {
        return;
    };
    match decoded {
        NavigationTarget::Root | NavigationTarget::CurrentMenu | NavigationTarget::NextStory => {}
        NavigationTarget::Menu(target_id) => {
            if !graph.menu_ids.contains(target_id) {
                errors.push(
                    UserMessage::new(codes::VALIDATION_PROJECT_TARGET_MISSING)
                        .param("entry_name", entry_name.value())
                        .param("target_label", target_label.value())
                        .into_transport(),
                );
            } else if graph
                .menu_playable_counts
                .get(target_id)
                .copied()
                .unwrap_or(0)
                == 0
            {
                errors.push(
                    UserMessage::new(codes::VALIDATION_PROJECT_TARGET_UNPLAYABLE)
                        .param("entry_name", entry_name.value())
                        .param("target_label", target_label.value())
                        .into_transport(),
                );
            }
        }
        NavigationTarget::Story(target_id) | NavigationTarget::StoryPlay(target_id) => {
            if !graph.story_ids.contains(target_id) {
                errors.push(
                    UserMessage::new(codes::VALIDATION_PROJECT_TARGET_MISSING)
                        .param("entry_name", entry_name.value())
                        .param("target_label", target_label.value())
                        .into_transport(),
                );
            }
        }
        NavigationTarget::StoryHomeStep(target_id) => {
            if !graph.story_ids.contains(target_id) {
                errors.push(
                    UserMessage::new(codes::VALIDATION_PROJECT_TARGET_MISSING)
                        .param("entry_name", entry_name.value())
                        .param("target_label", target_label.value())
                        .into_transport(),
                );
            } else if !graph.story_home_step_ids.contains(target_id) {
                errors.push(
                    UserMessage::new(codes::VALIDATION_ENDING_RETURN_MISSING)
                        .param("entry_name", entry_name.value())
                        .into_transport(),
                );
            }
        }
    }
}

fn is_preserved_native_helper_shared_entry(entry: &ProjectEntry) -> bool {
    let Some(controls) = entry.control_settings.as_ref() else {
        return false;
    };
    entry.entry_type == "menu"
        && entry
            .native_stage_id
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        && entry
            .audio
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        && entry
            .image
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        && entry.auto_black_image
        && controls.wheel == Some(false)
        && controls.ok == Some(true)
        && controls.home == Some(true)
        && controls.pause == Some(false)
        && controls.autoplay == Some(true)
        // Sa sortie unique vise un nœud déjà placé : l'import la consigne hors
        // arbre, sans enfant.
        && entry.children.is_empty()
}

/// Id d'entrée ciblé par une cible typée (menu:/story:/story_play:/story_home_step:), ou None.
fn decode_target_entry_id(target: &str) -> Option<&str> {
    match decode_navigation_target(target)? {
        NavigationTarget::Menu(id)
        | NavigationTarget::Story(id)
        | NavigationTarget::StoryPlay(id)
        | NavigationTarget::StoryHomeStep(id) => Some(id),
        NavigationTarget::Root | NavigationTarget::CurrentMenu | NavigationTarget::NextStory => {
            None
        }
    }
}

pub(crate) fn project_root_entries(project: &Project) -> Vec<ProjectEntry> {
    let mut entries = project.root_entries.clone();
    normalize_imported_continuation_clones(&mut entries);
    entries
}

pub(crate) fn project_shared_entries(project: &Project) -> Vec<ProjectEntry> {
    let mut entries = project.shared_entries.clone();
    normalize_imported_continuation_clones(&mut entries);
    entries
}

fn is_imported_continuation_menu(entry: &ProjectEntry) -> bool {
    entry.entry_type == "menu"
        && entry.id.contains("-sequence-choice-")
        && entry.name.trim_start().starts_with("Suite apres")
}

/// Continuation importée admise sans audio : le drapeau `importedContinuation`,
/// lu comme le JS, que le dossier soit renommé ou réidentifié. La forme
/// (identifiant et nom) ne sert que de repli aux projets antérieurs au drapeau.
fn is_silent_imported_continuation(entry: &ProjectEntry) -> bool {
    entry.entry_type == "menu"
        && entry
            .imported_continuation
            .unwrap_or_else(|| is_imported_continuation_menu(entry))
}

fn normalize_imported_continuation_clones(entries: &mut [ProjectEntry]) {
    for entry in entries {
        if entry.entry_type == "menu" {
            if is_imported_continuation_menu(entry) {
                prefix_continuation_children(entry);
            }
            normalize_imported_continuation_clones(&mut entry.children);
        }
    }
}

fn prefix_continuation_children(menu: &mut ProjectEntry) {
    let prefix = menu.id.clone();
    let mut id_map = HashMap::new();
    for child in &menu.children {
        collect_continuation_id_map(child, &prefix, &mut id_map);
    }
    if id_map.is_empty() {
        return;
    }
    for child in &mut menu.children {
        apply_continuation_id_map(child, &id_map);
    }
}

fn collect_continuation_id_map(
    entry: &ProjectEntry,
    prefix: &str,
    id_map: &mut HashMap<String, String>,
) {
    let id = entry.id.trim();
    if !id.is_empty() && !id.starts_with(&format!("{prefix}-")) {
        id_map.insert(id.to_string(), format!("{prefix}-{id}"));
    }
    for child in &entry.children {
        collect_continuation_id_map(child, prefix, id_map);
    }
}

fn rewrite_prefixed_navigation_target(
    value: &mut Option<String>,
    id_map: &HashMap<String, String>,
) {
    let Some(target) = value.as_deref() else {
        return;
    };
    let target = target.trim();
    for prefix in ["story_home_step:", "story_play:", "story:", "menu:"] {
        if let Some(id) = target.strip_prefix(prefix) {
            if let Some(new_id) = id_map.get(id) {
                *value = Some(format!("{prefix}{new_id}"));
            }
            return;
        }
    }
    if let Some(new_id) = id_map.get(target) {
        *value = Some(new_id.clone());
    }
}

fn rewrite_prefixed_navigation_target_value(value: &mut String, id_map: &HashMap<String, String>) {
    let mut rewritten = Some(std::mem::take(value));
    rewrite_prefixed_navigation_target(&mut rewritten, id_map);
    if let Some(next) = rewritten {
        *value = next;
    }
}

fn apply_continuation_id_map(entry: &mut ProjectEntry, id_map: &HashMap<String, String>) {
    if let Some(new_id) = id_map.get(entry.id.trim()) {
        entry.id = new_id.clone();
    }
    rewrite_prefixed_navigation_target(&mut entry.return_after_play, id_map);
    rewrite_prefixed_navigation_target(&mut entry.return_on_home, id_map);
    rewrite_prefixed_navigation_target(&mut entry.title_return_on_home, id_map);
    rewrite_prefixed_navigation_target(&mut entry.after_playback_prompt_ok_target, id_map);
    rewrite_prefixed_navigation_target(&mut entry.after_playback_prompt_home_target, id_map);
    for step in &mut entry.after_playback_sequence {
        rewrite_prefixed_navigation_target(&mut step.ok_target, id_map);
        for target in &mut step.ok_choice_targets {
            rewrite_prefixed_navigation_target_value(target, id_map);
        }
        rewrite_prefixed_navigation_target(&mut step.home_target, id_map);
    }
    if let Some(step) = &mut entry.after_playback_home_step {
        rewrite_prefixed_navigation_target(&mut step.ok_target, id_map);
        for target in &mut step.ok_choice_targets {
            rewrite_prefixed_navigation_target_value(target, id_map);
        }
        rewrite_prefixed_navigation_target(&mut step.home_target, id_map);
    }
    for child in &mut entry.children {
        apply_continuation_id_map(child, id_map);
    }
}

fn count_content_entries(entries: &[ProjectEntry]) -> usize {
    let mut total = 0usize;
    for entry in entries {
        match entry.entry_type.as_str() {
            "menu" => total += count_content_entries(&entry.children),
            _ => total += 1,
        }
    }
    total
}

fn count_playable_descendants(entry: &ProjectEntry) -> usize {
    match entry.entry_type.as_str() {
        "story" | "zip" => 1,
        "menu" => entry.children.iter().map(count_playable_descendants).sum(),
        _ => 0,
    }
}

fn has_playable_descendants(entry: &ProjectEntry) -> bool {
    match entry.entry_type.as_str() {
        "story" | "zip" => true,
        "menu" => entry.children.iter().any(has_playable_descendants),
        _ => false,
    }
}

fn collect_entry_graph_stats(
    entries: &[ProjectEntry],
    auto_next: bool,
    menu_ids: &mut HashSet<String>,
    story_ids: &mut HashSet<String>,
    story_home_step_ids: &mut HashSet<String>,
    id_counts: &mut HashMap<String, usize>,
    menu_playable_counts: &mut HashMap<String, usize>,
) {
    for entry in entries {
        let entry_id = entry.id.trim();
        if !entry_id.is_empty() {
            *id_counts.entry(entry_id.to_string()).or_insert(0) += 1;
        }

        if entry.entry_type == "menu" {
            if !entry_id.is_empty() {
                menu_ids.insert(entry_id.to_string());
                menu_playable_counts
                    .insert(entry_id.to_string(), count_playable_descendants(entry));
            }
            collect_entry_graph_stats(
                &entry.children,
                auto_next,
                menu_ids,
                story_ids,
                story_home_step_ids,
                id_counts,
                menu_playable_counts,
            );
        } else if entry.entry_type == "story" && !entry_id.is_empty() {
            story_ids.insert(entry_id.to_string());
            // Seule une réaction Accueil que le constructeur construit peut être
            // visée par « Retour de fin » : sinon la cible ne se résout pas.
            let home = entry
                .control_settings
                .as_ref()
                .and_then(|c| c.home)
                .unwrap_or(true);
            if entry.after_playback_home_step.is_some()
                && end_home_step_is_active(auto_next, entry.after_playback_sequence.len(), home)
            {
                story_home_step_ids.insert(entry_id.to_string());
            }
        }
    }
}

fn collect_entry_ids<'a>(entries: &'a [ProjectEntry], ids: &mut HashSet<&'a str>) {
    for entry in entries {
        let entry_id = entry.id.trim();
        if !entry_id.is_empty() {
            ids.insert(entry_id);
        }
        if entry.entry_type == "menu" {
            collect_entry_ids(&entry.children, ids);
        }
    }
}

fn push_navigation_target_id<'a>(target: Option<&'a String>, ids: &mut Vec<&'a str>) {
    if let Some(target_id) = target.map(String::as_str).and_then(decode_target_entry_id) {
        ids.push(target_id);
    }
}

fn collect_navigation_target_ids<'a>(entry: &'a ProjectEntry, ids: &mut Vec<&'a str>) {
    push_navigation_target_id(entry.return_after_play.as_ref(), ids);
    push_navigation_target_id(entry.return_on_home.as_ref(), ids);
    if !entry.title_return_on_home_none {
        push_navigation_target_id(entry.title_return_on_home.as_ref(), ids);
    }
    push_navigation_target_id(entry.after_playback_prompt_ok_target.as_ref(), ids);
    if !entry.after_playback_prompt_home_none {
        push_navigation_target_id(entry.after_playback_prompt_home_target.as_ref(), ids);
    }
    for step in &entry.after_playback_sequence {
        push_navigation_target_id(step.ok_target.as_ref(), ids);
        for target in &step.ok_choice_targets {
            if let Some(target_id) = decode_target_entry_id(target) {
                ids.push(target_id);
            }
        }
        if !step.home_follows_ok && !step.home_none {
            push_navigation_target_id(step.home_target.as_ref(), ids);
        }
    }
    if let Some(step) = &entry.after_playback_home_step {
        push_navigation_target_id(step.ok_target.as_ref(), ids);
        for target in &step.ok_choice_targets {
            if let Some(target_id) = decode_target_entry_id(target) {
                ids.push(target_id);
            }
        }
        if !step.home_follows_ok && !step.home_none {
            push_navigation_target_id(step.home_target.as_ref(), ids);
        }
    }
}

fn find_entry_by_id<'a>(entries: &'a [ProjectEntry], entry_id: &str) -> Option<&'a ProjectEntry> {
    for entry in entries {
        if entry.id.trim() == entry_id {
            return Some(entry);
        }
        if entry.entry_type == "menu" {
            if let Some(found) = find_entry_by_id(&entry.children, entry_id) {
                return Some(found);
            }
        }
    }
    None
}

fn mark_entry_reachable(
    entry: &ProjectEntry,
    shared_ids: &HashSet<&str>,
    reachable_shared_ids: &mut HashSet<String>,
    queue: &mut Vec<ProjectEntry>,
) {
    let entry_id = entry.id.trim();
    if !entry_id.is_empty() && shared_ids.contains(entry_id) {
        reachable_shared_ids.insert(entry_id.to_string());
    }
    queue.push(entry.clone());
    if entry.entry_type == "menu" {
        for child in &entry.children {
            mark_entry_reachable(child, shared_ids, reachable_shared_ids, queue);
        }
    }
}

fn reachable_shared_entry_ids(
    root_entries: &[ProjectEntry],
    shared_entries: &[ProjectEntry],
) -> HashSet<String> {
    let mut shared_ids = HashSet::new();
    collect_entry_ids(shared_entries, &mut shared_ids);
    if shared_ids.is_empty() {
        return HashSet::new();
    }

    let mut reachable = HashSet::new();
    let mut processed = HashSet::new();
    let mut queue = Vec::new();
    for entry in root_entries {
        mark_entry_reachable(entry, &shared_ids, &mut reachable, &mut queue);
    }

    while let Some(entry) = queue.pop() {
        let entry_id = entry.id.trim().to_string();
        if !entry_id.is_empty() && !processed.insert(entry_id) {
            continue;
        }
        let mut target_ids = Vec::new();
        collect_navigation_target_ids(&entry, &mut target_ids);
        for target_id in target_ids {
            if !shared_ids.contains(target_id) {
                continue;
            }
            if let Some(target) = find_entry_by_id(shared_entries, target_id) {
                mark_entry_reachable(target, &shared_ids, &mut reachable, &mut queue);
            }
        }
    }

    reachable
}

fn validate_shared_entries_reachable(
    entries: &[ProjectEntry],
    reachable_ids: &HashSet<String>,
    context: &MessageLabel,
    errors: &mut Vec<String>,
) {
    for entry in entries {
        let entry_name = display_label(
            &entry.name,
            &if entry.entry_type == "menu" {
                MessageLabel::literal("Collection", codes::LABEL_PROJECT_COLLECTION)
            } else {
                MessageLabel::literal("Element", codes::LABEL_PROJECT_ELEMENT)
            },
        );
        let entry_context = MessageLabel::new(
            format!("{} / {}", context, entry_name),
            UserMessage::new(codes::LABEL_PROJECT_PATH)
                .param("context", context.value())
                .param("name", entry_name.value()),
        );
        if !entry.id.trim().is_empty() && !reachable_ids.contains(entry.id.trim()) {
            if is_preserved_native_helper_shared_entry(entry) {
                continue;
            }
            errors.push(
                UserMessage::new(codes::VALIDATION_SHARED_ELEMENT_UNUSED)
                    .param("entry_context", entry_context.value())
                    .into_transport(),
            );
        }
        if entry.entry_type == "menu" {
            validate_shared_entries_reachable(
                &entry.children,
                reachable_ids,
                &entry_context,
                errors,
            );
        }
    }
}

fn validate_navigation_targets(
    entries: &[ProjectEntry],
    graph: &NavigationValidationContext<'_>,
    context: &MessageLabel,
    auto_next: bool,
    errors: &mut Vec<String>,
) {
    for entry in entries {
        let fallback_name = if entry.entry_type == "menu" {
            MessageLabel::literal("Collection", codes::LABEL_PROJECT_COLLECTION)
        } else {
            MessageLabel::literal("Histoire", codes::LABEL_PROJECT_STORY)
        };
        let entry_name = display_label(&entry.name, &fallback_name);
        let entry_context = MessageLabel::new(
            format!("{} / {}", context, entry_name),
            UserMessage::new(codes::LABEL_PROJECT_PATH)
                .param("context", context.value())
                .param("name", entry_name.value()),
        );

        // Auto-next enchaîne l'histoire suivante : le constructeur ne lit ni
        // `returnAfterPlay` ni les fins locales.
        if !auto_next {
            validate_navigation_target(
                entry.return_after_play.as_deref(),
                &entry_name,
                &MessageLabel::literal(
                    "la destination de navigation après lecture",
                    codes::LABEL_PROJECT_AFTER_PLAY_TARGET,
                ),
                graph,
                errors,
            );
        }
        if !entry.return_on_home_none {
            validate_navigation_target(
                entry.return_on_home.as_deref(),
                &entry_name,
                &MessageLabel::literal(
                    "la destination du bouton Accueil",
                    codes::LABEL_PROJECT_HOME_TARGET,
                ),
                graph,
                errors,
            );
        }
        if !entry.title_return_on_home_none {
            validate_navigation_target(
                entry.title_return_on_home.as_deref(),
                &entry_name,
                &MessageLabel::literal(
                    "la destination du bouton Accueil du titre",
                    codes::LABEL_PROJECT_TITLE_HOME_TARGET,
                ),
                graph,
                errors,
            );
        }
        let sequence_len = entry.after_playback_sequence.len();
        let has_prompt_audio = entry
            .after_playback_prompt_audio
            .as_deref()
            .is_some_and(|path| !path.trim().is_empty());
        if has_prompt_audio && end_prompt_is_active(auto_next, sequence_len) {
            validate_navigation_target(
                entry.after_playback_prompt_ok_target.as_deref(),
                &entry_name,
                &MessageLabel::literal(
                    "la destination OK du prompt final",
                    codes::LABEL_PROJECT_PROMPT_OK_TARGET,
                ),
                graph,
                errors,
            );
            if !entry.after_playback_prompt_home_none {
                validate_navigation_target(
                    entry.after_playback_prompt_home_target.as_deref(),
                    &entry_name,
                    &MessageLabel::literal(
                        "la destination Accueil du prompt final",
                        codes::LABEL_PROJECT_PROMPT_HOME_TARGET,
                    ),
                    graph,
                    errors,
                );
            }
        }
        let active_sequence = if end_sequence_is_active(auto_next, sequence_len) {
            entry.after_playback_sequence.as_slice()
        } else {
            &[]
        };
        for (index, step) in active_sequence.iter().enumerate() {
            let step_label = MessageLabel::new(
                format!("la destination OK fin {}", index + 1),
                UserMessage::new(codes::LABEL_PROJECT_STEP_OK).param("index", index + 1),
            );
            validate_navigation_target(
                step.ok_target.as_deref(),
                &entry_name,
                &step_label,
                graph,
                errors,
            );
            for target in &step.ok_choice_targets {
                validate_navigation_target(
                    Some(target.as_str()),
                    &entry_name,
                    &step_label,
                    graph,
                    errors,
                );
            }
            if !step.home_follows_ok && !step.home_none {
                let step_label = MessageLabel::new(
                    format!("la destination Accueil fin {}", index + 1),
                    UserMessage::new(codes::LABEL_PROJECT_STEP_HOME).param("index", index + 1),
                );
                validate_navigation_target(
                    step.home_target.as_deref(),
                    &entry_name,
                    &step_label,
                    graph,
                    errors,
                );
            }
        }
        if let Some(step) = entry.after_playback_home_step.as_ref().filter(|_| {
            end_home_step_is_active(
                auto_next,
                sequence_len,
                entry
                    .control_settings
                    .as_ref()
                    .and_then(|c| c.home)
                    .unwrap_or(true),
            )
        }) {
            validate_navigation_target(
                step.ok_target.as_deref(),
                &entry_name,
                &MessageLabel::literal(
                    "la destination OK du retour Home de fin",
                    codes::LABEL_ENDING_HOME_OK_TARGET,
                ),
                graph,
                errors,
            );
            for target in &step.ok_choice_targets {
                validate_navigation_target(
                    Some(target.as_str()),
                    &entry_name,
                    &MessageLabel::literal(
                        "la destination OK du retour Home de fin",
                        codes::LABEL_ENDING_HOME_OK_TARGET,
                    ),
                    graph,
                    errors,
                );
            }
            if !step.home_follows_ok && !step.home_none {
                validate_navigation_target(
                    step.home_target.as_deref(),
                    &entry_name,
                    &MessageLabel::literal(
                        "la destination Accueil du retour Home de fin",
                        codes::LABEL_ENDING_HOME_HOME_TARGET,
                    ),
                    graph,
                    errors,
                );
            }
        }

        if entry.entry_type == "menu" {
            validate_navigation_targets(&entry.children, graph, &entry_context, auto_next, errors);
        }
    }
}

/// Vérifie sur disque un média facultatif : absent, rien à vérifier.
fn validate_optional_file(
    path: Option<&str>,
    label: &MessageLabel,
    file_validation: FileValidation,
    errors: &mut Vec<String>,
) {
    let Some(path) = path.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    if file_validation.checks_disk() {
        if let Err(err) = validate_existing_file_path_with_label(path, label) {
            errors.push(err);
        }
    }
}

fn validate_project_entry_for_generation(
    entry: &ProjectEntry,
    context: &MessageLabel,
    file_validation: FileValidation,
    auto_next: bool,
    errors: &mut Vec<String>,
) {
    let trimmed_id = entry.id.trim();
    if trimmed_id.is_empty() {
        errors.push(
            UserMessage::new(codes::VALIDATION_ELEMENT_ID_MISSING)
                .param("context", context.value())
                .into_transport(),
        );
    } else if trimmed_id == "root" {
        errors.push(
            UserMessage::new(codes::VALIDATION_ROOT_ID_RESERVED)
                .param("context", context.value())
                .into_transport(),
        );
    }

    match entry.entry_type.as_str() {
        "menu" => {
            if !has_playable_descendants(entry) {
                errors.push(
                    UserMessage::new(codes::VALIDATION_PROJECT_COLLECTION_EMPTY)
                        .param("context", context.value())
                        .into_transport(),
                );
            }

            if (is_silent_imported_continuation(entry)
                || is_preserved_native_helper_shared_entry(entry))
                && entry.audio.as_deref().unwrap_or("").trim().is_empty()
            {
                // Stage natif silencieux préservé depuis l'import.
            } else {
                if let Some(menu_audio) = required_file_path(
                    entry.audio.as_deref(),
                    &MessageLabel::new(
                        format!("{} : audio menu", context),
                        UserMessage::new(codes::LABEL_PROJECT_MENU_AUDIO)
                            .param("context", context.value()),
                    ),
                    errors,
                ) {
                    if file_validation.checks_disk() {
                        if let Err(err) =
                            validate_existing_file_path_with_label(menu_audio, context)
                        {
                            errors.push(err);
                        }
                    }
                }
            }

            let menu_image_label = MessageLabel::new(
                format!("{} : image menu", context),
                UserMessage::new(codes::LABEL_PROJECT_MENU_IMAGE).param("context", context.value()),
            );
            if entry.auto_black_image {
                // autoBlackImage : le générateur produit un écran noir et n'écrit pas
                // l'image éventuellement conservée ; elle n'est ni requise ni vérifiée.
            } else if let Some(menu_image) = entry
                .image
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if file_validation.checks_disk() {
                    if let Err(err) =
                        validate_existing_file_path_with_label(menu_image, &menu_image_label)
                    {
                        errors.push(err);
                    }
                }
            } else {
                errors.push(
                    UserMessage::new(codes::VALIDATION_FIELD_MISSING_FEMININE)
                        .param("menu_image_label", menu_image_label.value())
                        .into_transport(),
                );
            }

            for child in &entry.children {
                let child_name = display_label(
                    &child.name,
                    &MessageLabel::literal("Element", codes::LABEL_PROJECT_ELEMENT),
                );
                validate_project_entry_for_generation(
                    child,
                    &MessageLabel::new(
                        format!("{} / {}", context, child_name),
                        UserMessage::new(codes::LABEL_PROJECT_PATH)
                            .param("context", context.value())
                            .param("name", child_name.value()),
                    ),
                    file_validation,
                    auto_next,
                    errors,
                );
            }
        }
        "zip" => {
            let zip_label = MessageLabel::new(
                format!("{} : ZIP", context),
                UserMessage::new(codes::LABEL_PROJECT_ZIP).param("context", context.value()),
            );
            if let Some(zip_path) =
                required_file_path(entry.zip_path.as_deref(), &zip_label, errors)
            {
                if file_validation.checks_disk() {
                    if let Err(err) = validate_existing_pack_path(zip_path) {
                        errors.push(
                            UserMessage::new(codes::VALIDATION_IMPORTED_ARCHIVE_INVALID)
                                .param("zip_label", zip_label.value())
                                .param("reason", (err).to_string())
                                .with_detail((err).to_string())
                                .into_transport(),
                        );
                    }
                }
            }
        }
        _ => {
            if entry.entry_type != "story" {
                errors.push(
                    UserMessage::new(codes::VALIDATION_ELEMENT_TYPE_UNSUPPORTED)
                        .param("context", context.value())
                        .param("entry_entry_type", (entry.entry_type).to_string())
                        .into_transport(),
                );
            } else {
                validate_story_entry_for_generation(entry, context, file_validation, errors);
                // Médias de fin : seuls ceux que le constructeur écrit sont vérifiés.
                // Une étape ou une réaction sans média reste valide (écran muet).
                let sequence_len = entry.after_playback_sequence.len();
                if end_prompt_is_active(auto_next, sequence_len) {
                    validate_optional_file(
                        entry.after_playback_prompt_audio.as_deref(),
                        &MessageLabel::new(
                            format!("{} : audio fin histoire", context),
                            UserMessage::new(codes::LABEL_PROJECT_ENDING_AUDIO)
                                .param("context", context.value()),
                        ),
                        file_validation,
                        errors,
                    );
                }
                if end_sequence_is_active(auto_next, sequence_len) {
                    for (index, step) in entry.after_playback_sequence.iter().enumerate() {
                        validate_optional_file(
                            step.audio.as_deref(),
                            &MessageLabel::new(
                                format!("{} : audio de fin {}", context, index + 1),
                                UserMessage::new(codes::LABEL_PROJECT_STEP_AUDIO)
                                    .param("context", context.value())
                                    .param("index", index + 1),
                            ),
                            file_validation,
                            errors,
                        );
                        validate_optional_file(
                            step.image.as_deref(),
                            &MessageLabel::new(
                                format!("{} : image de fin {}", context, index + 1),
                                UserMessage::new(codes::LABEL_PROJECT_STEP_IMAGE)
                                    .param("context", context.value())
                                    .param("index", index + 1),
                            ),
                            file_validation,
                            errors,
                        );
                    }
                }
                if let Some(step) = entry.after_playback_home_step.as_ref().filter(|_| {
                    end_home_step_is_active(
                        auto_next,
                        sequence_len,
                        entry
                            .control_settings
                            .as_ref()
                            .and_then(|c| c.home)
                            .unwrap_or(true),
                    )
                }) {
                    validate_optional_file(
                        step.audio.as_deref(),
                        &MessageLabel::new(
                            format!("{} : audio de la réaction Accueil", context),
                            UserMessage::new(codes::LABEL_PROJECT_HOME_AUDIO)
                                .param("context", context.value()),
                        ),
                        file_validation,
                        errors,
                    );
                    validate_optional_file(
                        step.image.as_deref(),
                        &MessageLabel::new(
                            format!("{} : image de la réaction Accueil", context),
                            UserMessage::new(codes::LABEL_PROJECT_HOME_IMAGE)
                                .param("context", context.value()),
                        ),
                        file_validation,
                        errors,
                    );
                }
            }
        }
    }
}

fn validate_project_for_generation_with_mode(
    project: &Project,
    file_validation: FileValidation,
) -> Result<(), String> {
    validate_project_menu_depth(project)?;

    let mut errors = Vec::new();
    let is_simple = project.project_type.as_deref() == Some("simple");
    let root_entries = project_root_entries(project);
    let shared_entries = project_shared_entries(project);

    if !project.shared_entries.is_empty() {
        errors.push(
            UserMessage::new(codes::VALIDATION_AUTHORING_SHARED_UNSUPPORTED).into_transport(),
        );
    }

    if project.project_type.is_none() {
        errors.push(UserMessage::new(codes::VALIDATION_PROJECT_TYPE_UNSELECTED).into_transport());
    }

    if let Some(ritual) = project.global_options.ritual.as_ref().filter(|ritual| {
        ritual.enabled
            && project.project_type.as_deref() == Some("pack")
            && project.native_graph.is_none()
    }) {
        use crate::native_pack::{canonicalize_project, ritual as bedtime};
        let canonical = canonicalize_project(project);
        let candidates = bedtime::candidates(&canonical.entries, ritual);
        if bedtime::effective_count(ritual.count, candidates.len()).is_none()
            || ritual.title.trim().is_empty()
            || ritual.message.trim().is_empty()
        {
            errors.push(UserMessage::new(codes::VALIDATION_RITUAL_CONFIGURATION).into_transport());
        }
        for (path, label) in [
            (&ritual.title_audio, &ritual.title),
            (&ritual.title_image, &ritual.title),
            (&ritual.message_audio, &ritual.message),
            (&ritual.message_image, &ritual.message),
        ] {
            let label = MessageLabel::data(label);
            if let Some(path) = required_file_path(path.as_deref(), &label, &mut errors) {
                validate_optional_file(Some(path), &label, file_validation, &mut errors);
            }
        }
    }

    if let Some(root_audio) = required_file_path(
        project.root_audio.as_deref(),
        &MessageLabel::literal("Audio racine", codes::LABEL_PROJECT_ROOT_AUDIO),
        &mut errors,
    ) {
        if file_validation.checks_disk() {
            if let Err(err) = validate_existing_file_path_with_label(
                root_audio,
                &MessageLabel::literal("Audio racine", codes::LABEL_PROJECT_ROOT_AUDIO),
            ) {
                errors.push(err);
            }
        }
    }

    if let Some(root_image) = required_file_path(
        project.root_image.as_deref(),
        &MessageLabel::literal("Image de couverture", codes::LABEL_PROJECT_COVER_IMAGE),
        &mut errors,
    ) {
        if file_validation.checks_disk() {
            if let Err(err) = validate_existing_file_path_with_label(
                root_image,
                &MessageLabel::literal("Image de couverture", codes::LABEL_PROJECT_COVER_IMAGE),
            ) {
                errors.push(err);
            }
        }
    }

    if !is_simple {
        if let Some(thumbnail) = required_file_path(
            project.thumbnail_image.as_deref(),
            &MessageLabel::literal(
                "Image bibliotheque (STUdio/LuniiQt)",
                codes::LABEL_PROJECT_LIBRARY_IMAGE,
            ),
            &mut errors,
        ) {
            if file_validation.checks_disk() {
                if let Err(err) = validate_existing_file_path_with_label(
                    thumbnail,
                    &MessageLabel::literal(
                        "Image bibliotheque",
                        codes::LABEL_PROJECT_LIBRARY_IMAGE_FILE,
                    ),
                ) {
                    errors.push(err);
                }
            }
        }
    } else if let Some(thumbnail) = project
        .thumbnail_image
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        if file_validation.checks_disk() {
            if let Err(err) = validate_existing_file_path_with_label(
                thumbnail,
                &MessageLabel::literal("Thumbnail", codes::LABEL_PROJECT_THUMBNAIL),
            ) {
                errors.push(err);
            }
        }
    }

    // Message de fin global : vérifié seulement si une histoire l'emprunte ;
    // remplacé partout par des fins locales, ou sous Auto-next, il est inactif.
    let auto_next = project.global_options.auto_next;
    let has_night_audio = project
        .night_mode_audio
        .as_deref()
        .is_some_and(|path| !path.trim().is_empty());
    let global_end_active = (project.global_options.night_mode || has_night_audio)
        && global_end_message_is_reached(&canonicalize_project(project));
    if global_end_active {
        let night_audio = if project.global_options.night_mode {
            required_file_path(
                project.night_mode_audio.as_deref(),
                &MessageLabel::literal("Audio mode nuit", codes::LABEL_PROJECT_NIGHT_AUDIO),
                &mut errors,
            )
        } else {
            project.night_mode_audio.as_deref().map(str::trim)
        };
        if let Some(night_audio) = night_audio {
            if file_validation.checks_disk() {
                if let Err(err) = validate_existing_file_path_with_label(
                    night_audio,
                    &MessageLabel::literal("Audio mode nuit", codes::LABEL_PROJECT_NIGHT_AUDIO),
                ) {
                    errors.push(err);
                }
            }
        }
    }

    if is_simple {
        match root_entries
            .iter()
            .find(|entry| entry.entry_type != "menu" && entry.entry_type != "zip")
        {
            // L'histoire simple ne porte que son récit : son titre et son image
            // sont l'audio et l'image racine, vérifiés plus haut
            // (`build_simple_story` ne lit rien d'autre sur l'histoire).
            Some(story) => {
                let label = &MessageLabel::literal(
                    "Histoire principale : audio",
                    codes::LABEL_PROJECT_MAIN_AUDIO,
                );
                if let Some(audio) = required_file_path(story.audio.as_deref(), label, &mut errors)
                {
                    if file_validation.checks_disk() {
                        if let Err(err) = validate_existing_file_path_with_label(audio, label) {
                            errors.push(err);
                        }
                    }
                }
            }
            None => {
                errors.push(UserMessage::new(codes::VALIDATION_MAIN_STORY_MISSING).into_transport())
            }
        }
    } else {
        let total_items = count_content_entries(&root_entries);
        if total_items == 0 {
            errors.push(UserMessage::new(codes::VALIDATION_PACK_STORIES_MISSING).into_transport());
        }

        let mut menu_ids = HashSet::new();
        let mut story_ids = HashSet::new();
        let mut story_home_step_ids = HashSet::new();
        let mut id_counts = HashMap::new();
        let mut menu_playable_counts = HashMap::new();
        collect_entry_graph_stats(
            &root_entries,
            auto_next,
            &mut menu_ids,
            &mut story_ids,
            &mut story_home_step_ids,
            &mut id_counts,
            &mut menu_playable_counts,
        );
        collect_entry_graph_stats(
            &shared_entries,
            auto_next,
            &mut menu_ids,
            &mut story_ids,
            &mut story_home_step_ids,
            &mut id_counts,
            &mut menu_playable_counts,
        );
        for (entry_id, count) in id_counts.iter() {
            if *count > 1 {
                errors.push(
                    UserMessage::new(codes::VALIDATION_ELEMENT_ID_DUPLICATED)
                        .param("count", (count).to_string())
                        .param("entry_id", (entry_id).to_string())
                        .into_transport(),
                );
            }
        }
        if id_counts.contains_key("root") {
            errors.push(
                UserMessage::new(codes::VALIDATION_ELEMENT_ROOT_ID_RESERVED).into_transport(),
            );
        }
        let navigation_graph = NavigationValidationContext {
            menu_ids: &menu_ids,
            menu_playable_counts: &menu_playable_counts,
            story_ids: &story_ids,
            story_home_step_ids: &story_home_step_ids,
        };
        validate_navigation_targets(
            &root_entries,
            &navigation_graph,
            &MessageLabel::literal("Racine", codes::LABEL_PROJECT_ROOT),
            auto_next,
            &mut errors,
        );
        validate_navigation_targets(
            &shared_entries,
            &navigation_graph,
            &MessageLabel::literal("Éléments partagés", codes::LABEL_PROJECT_SHARED),
            auto_next,
            &mut errors,
        );
        // Une destination du message de fin global qui ne mène plus nulle part
        // (histoire ou dossier supprimé) reste à corriger : le constructeur la
        // remplacerait sans le dire par le retour propre à chaque histoire.
        if global_end_active {
            validate_navigation_target(
                project.night_mode_return.as_deref(),
                &MessageLabel::literal("Message de fin", codes::LABEL_PROJECT_END_MESSAGE),
                &MessageLabel::literal(
                    "la destination après le message",
                    codes::LABEL_PROJECT_END_MESSAGE_TARGET,
                ),
                &navigation_graph,
                &mut errors,
            );
            validate_navigation_target(
                project.night_mode_home_return.as_deref(),
                &MessageLabel::literal("Message de fin", codes::LABEL_PROJECT_END_MESSAGE),
                &MessageLabel::literal(
                    "la destination du bouton Accueil",
                    codes::LABEL_PROJECT_HOME_TARGET,
                ),
                &navigation_graph,
                &mut errors,
            );
        }
        let reachable_shared_ids = reachable_shared_entry_ids(&root_entries, &shared_entries);
        validate_shared_entries_reachable(
            &shared_entries,
            &reachable_shared_ids,
            &MessageLabel::literal("Éléments partagés", codes::LABEL_PROJECT_SHARED),
            &mut errors,
        );

        for entry in &root_entries {
            let entry_name = display_label(
                &entry.name,
                &MessageLabel::literal("Element racine", codes::LABEL_PROJECT_ROOT_ELEMENT),
            );
            validate_project_entry_for_generation(
                entry,
                &entry_name,
                file_validation,
                auto_next,
                &mut errors,
            );
        }
        for entry in &shared_entries {
            let entry_name = display_label(
                &entry.name,
                &MessageLabel::literal("Element partage", codes::LABEL_PROJECT_SHARED_ELEMENT),
            );
            validate_project_entry_for_generation(
                entry,
                &entry_name,
                file_validation,
                auto_next,
                &mut errors,
            );
        }
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(UserMessage::new(codes::VALIDATION_PROJECT_ERRORS)
            .param(
                "errors",
                crate::support::user_message::message_list(&errors, "\n"),
            )
            .into_transport())
    }
}

pub(crate) fn validate_project_structure_for_generation(project: &Project) -> Result<(), String> {
    validate_project_for_generation_with_mode(project, FileValidation::StructureOnly)
}

pub(crate) fn validate_project_for_generation(project: &Project) -> Result<(), String> {
    validate_project_for_generation_with_mode(project, FileValidation::CheckDisk)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::project::{AfterPlaybackSequenceStep, EntryControlSettings, GlobalOptions};

    fn options() -> GlobalOptions {
        GlobalOptions {
            ritual: None,
            end_node: false,
            harmonize_loudness: true,
            add_silence: false,
            silence_mode: None,
            add_silence_duration_sec: crate::domain::project::AudioEdgeSilenceDuration::uniform(
                1.0,
            ),
            auto_next: false,
            night_mode: false,
            end_message_autoplay: true,
        }
    }

    fn base_project(project_type: &str) -> Project {
        Project {
            root_name: String::new(),
            end_node_name: String::new(),
            tree_color: None,
            name: "Validation test".to_string(),
            project_type: Some(project_type.to_string()),
            root_audio: None,
            root_image: None,
            thumbnail_image: None,
            night_mode_audio: None,
            night_mode_return: None,
            night_mode_home_return: None,
            native_graph: None,
            pack_version: 1,
            pack_description: String::new(),
            official_provenance: Default::default(),
            official_origin_uuid: None,
            contains_official_content: false,
            pack_uuid: String::new(),
            root_entries: Vec::new(),
            shared_entries: Vec::new(),
            global_options: options(),
        }
    }

    fn root_entry_story(name: &str) -> ProjectEntry {
        ProjectEntry {
            id: name.to_ascii_lowercase(),
            entry_type: "story".to_string(),
            name: name.to_string(),
            audio: Some("missing-story.mp3".to_string()),
            item_audio: Some("missing-title.mp3".to_string()),
            item_image: Some("missing-title.png".to_string()),
            ..ProjectEntry::default()
        }
    }

    #[test]
    fn validation_reports_simple_story_errors_from_root_entries() {
        let mut root_entries_project = base_project("simple");
        root_entries_project.root_entries = vec![root_entry_story("Simple")];

        let root_entries_errors = validate_project_for_generation(&root_entries_project)
            .expect_err("rootEntries simple should report missing files");

        assert!(crate::support::user_message::contains_code(
            &root_entries_errors,
            "VALIDATION_FIELD_MISSING_MASCULINE"
        ));
        assert!(crate::support::user_message::contains_code(
            &root_entries_errors,
            "LABEL_PROJECT_ROOT_AUDIO"
        ));
        assert!(root_entries_errors.contains("Histoire principale : audio"));
    }

    fn menu_with(id: &str, name: &str, children: Vec<ProjectEntry>) -> ProjectEntry {
        ProjectEntry {
            id: id.to_string(),
            entry_type: "menu".to_string(),
            name: name.to_string(),
            audio: Some("valid/menu.mp3".to_string()),
            image: Some("valid/menu.png".to_string()),
            children,
            ..ProjectEntry::default()
        }
    }

    fn project_with_nested_menus(depth: usize) -> Project {
        let mut entry = root_entry_story("Profonde");
        for level in (1..=depth).rev() {
            entry = menu_with(
                &format!("folder-{level}"),
                &format!("Dossier {level}"),
                vec![entry],
            );
        }
        let mut project = base_project("pack");
        project.root_entries = vec![entry];
        project
    }

    #[test]
    fn generation_validation_enforces_the_shared_menu_depth_first() {
        let limit = crate::domain::project_limits::max_menu_depth();
        let accepted_errors =
            validate_project_structure_for_generation(&project_with_nested_menus(limit))
                .err()
                .unwrap_or_default();
        assert!(!crate::support::user_message::contains_code(
            &accepted_errors,
            "VALIDATION_MENU_DEPTH_LIMIT"
        ));

        let observed = limit + 1;
        let rejected =
            validate_project_structure_for_generation(&project_with_nested_menus(observed))
                .expect_err("le niveau supplémentaire doit être bloquant");
        assert_eq!(
            rejected,
            crate::domain::project_limits::project_menu_depth_error(observed)
        );
    }

    /// L'ancien nœud Lien (`type: "ref"`, essai jamais publié) n'existe plus : un
    /// projet qui en porterait encore un est refusé à la génération comme tout type
    /// inconnu, au lieu d'être compté comme un choix jouable.
    #[test]
    fn a_legacy_link_entry_is_an_unsupported_element_type() {
        let mut project = base_project("pack");
        project.root_audio = Some("valid/root.mp3".to_string());
        project.root_image = Some("valid/root.png".to_string());
        project.root_entries = vec![menu_with(
            "menu-1",
            "Choix",
            vec![
                story_entry_with_paths("story-a", "Histoire A"),
                ProjectEntry {
                    id: "lien".to_string(),
                    entry_type: "ref".to_string(),
                    name: "Lien".to_string(),
                    ..ProjectEntry::default()
                },
            ],
        )];
        let errors =
            validate_project_for_generation(&project).expect_err("un ancien lien doit bloquer");
        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_ELEMENT_TYPE_UNSUPPORTED"
            ),
            "{errors}"
        );
    }

    #[test]
    fn shared_story_targeted_from_root_blocks_generation() {
        let mut project = base_project("pack");
        project.root_audio = Some("valid/root.mp3".to_string());
        project.root_image = Some("valid/root.png".to_string());
        project.thumbnail_image = Some("valid/thumb.png".to_string());
        project.root_entries = vec![ProjectEntry {
            return_after_play: Some("story:shared-story".to_string()),
            ..story_entry_with_paths("story-a", "Histoire A")
        }];
        project.shared_entries = vec![story_entry_with_paths("shared-story", "Scene commune")];

        let errors = validate_project_for_generation(&project)
            .expect_err("les elements partages ne sont plus authoring");
        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_AUTHORING_SHARED_UNSUPPORTED"
            ),
            "{errors}"
        );
    }

    #[test]
    fn unused_shared_story_blocks_generation() {
        let mut project = base_project("pack");
        project.root_audio = Some("valid/root.mp3".to_string());
        project.root_image = Some("valid/root.png".to_string());
        project.thumbnail_image = Some("valid/thumb.png".to_string());
        project.root_entries = vec![story_entry_with_paths("story-a", "Histoire A")];
        project.shared_entries = vec![story_entry_with_paths("shared-story", "Scene commune")];

        let errors = validate_project_for_generation(&project)
            .expect_err("les elements partages ne sont plus authoring");
        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_AUTHORING_SHARED_UNSUPPORTED"
            ),
            "{errors}"
        );
    }

    // ---- Parite avec le test JS scripts/validationParity.test.mjs ----
    // Les cas ci-dessous miroitent les fixtures de scripts/fixtures/validation-projects.json.
    // Si on ajoute une regle de validation : ajouter un cas ici ET dans le JSON, et
    // valider que les deux moteurs produisent le meme verdict (Ok / Err).

    fn story_entry_with_paths(id: &str, name: &str) -> ProjectEntry {
        ProjectEntry {
            id: id.to_string(),
            entry_type: "story".to_string(),
            name: name.to_string(),
            audio: Some("valid/story1.mp3".to_string()),
            item_audio: Some("valid/story1-title.mp3".to_string()),
            item_image: Some("valid/story1-title.png".to_string()),
            ..ProjectEntry::default()
        }
    }

    fn pack_project(entries: Vec<ProjectEntry>) -> Project {
        let mut project = base_project("pack");
        project.root_audio = Some("valid/root.mp3".to_string());
        project.root_image = Some("valid/root.png".to_string());
        project.thumbnail_image = Some("valid/thumb.png".to_string());
        project.root_entries = entries;
        project
    }

    #[test]
    fn explicit_silent_title_stage_does_not_require_item_audio() {
        let mut story = story_entry_with_paths("story-silent-title", "Titre silencieux");
        story.item_audio = None;
        story.silent_title_stage = true;
        story.title_control_settings = Some(EntryControlSettings {
            wheel: Some(true),
            ok: Some(true),
            home: Some(true),
            pause: Some(false),
            autoplay: Some(false),
        });
        let project = pack_project(vec![story]);

        validate_project_structure_for_generation(&project)
            .expect("un titre explicite silencieux est generable");
    }

    #[test]
    fn native_stage_id_does_not_exempt_story_selection_media() {
        let mut story = story_entry_with_paths("story-native", "Histoire native");
        story.native_stage_id = Some("native-stage".to_string());
        story.item_audio = None;
        story.item_image = None;
        let project = pack_project(vec![story]);

        let errors = validate_project_structure_for_generation(&project)
            .expect_err("nativeStageId ne doit pas masquer les medias manquants");

        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_PROJECT_MISSING_TITLE_AUDIO"
            ),
            "{errors}"
        );
        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_PROJECT_IMAGE_MISSING"
            ),
            "{errors}"
        );
    }

    #[test]
    fn story_play_missing_navigation_target_blocks_structure() {
        let mut source = story_entry_with_paths("source", "Source");
        source.return_after_play = Some("story_play:missing".to_string());
        let project = pack_project(vec![source]);

        let errors = validate_project_structure_for_generation(&project)
            .expect_err("story_play:missing doit bloquer");

        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_PROJECT_TARGET_MISSING"
            ),
            "{errors}"
        );
    }

    #[test]
    fn story_missing_navigation_target_blocks_structure() {
        let mut source = story_entry_with_paths("source", "Source");
        source.return_on_home = Some("story:missing".to_string());
        let project = pack_project(vec![source]);

        let errors = validate_project_structure_for_generation(&project)
            .expect_err("story:missing doit bloquer");

        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_PROJECT_TARGET_MISSING"
            ),
            "{errors}"
        );
    }

    #[test]
    fn story_home_step_target_without_home_step_blocks_structure() {
        let mut source = story_entry_with_paths("source", "Source");
        source.title_return_on_home = Some("story_home_step:target".to_string());
        let target = story_entry_with_paths("target", "Target");
        let project = pack_project(vec![source, target]);

        let errors = validate_project_structure_for_generation(&project)
            .expect_err("story_home_step vers une histoire sans home step doit bloquer");

        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_ENDING_RETURN_MISSING"
            ),
            "{errors}"
        );
    }

    #[test]
    fn preserved_native_helper_shared_entry_is_rejected_with_shared_entries() {
        let mut project = pack_project(vec![story_entry_with_paths("story-a", "Histoire A")]);
        project.shared_entries = vec![ProjectEntry {
            id: "helper".to_string(),
            entry_type: "menu".to_string(),
            name: "Helper".to_string(),
            native_stage_id: Some("helper".to_string()),
            auto_black_image: true,
            control_settings: Some(EntryControlSettings {
                wheel: Some(false),
                ok: Some(true),
                home: Some(true),
                pause: Some(false),
                autoplay: Some(true),
            }),
            ..ProjectEntry::default()
        }];

        let errors = validate_project_structure_for_generation(&project)
            .expect_err("les helpers partages natifs ne sont plus authoring");

        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_AUTHORING_SHARED_UNSUPPORTED"
            ),
            "{errors}"
        );
    }

    #[test]
    fn parity_pack_valid_minimal_passes_validation() {
        // Equivalent JSON : pack_valid_minimal. JS = ok, Rust = Ok.
        // Note : les paths n'existent pas sur disque, donc validate_existing_file_path_with_label va echouer.
        // Cote JS, fileAudit force ces paths a true ; cote Rust, on ne peut pas mocker le FS sans
        // toucher au code de prod. On verifie donc que les erreurs Rust portent UNIQUEMENT sur
        // l'inaccessibilite disque, jamais sur la structure du projet.
        let mut project = base_project("pack");
        project.root_audio = Some("valid/root.mp3".to_string());
        project.root_image = Some("valid/root.png".to_string());
        project.thumbnail_image = Some("valid/thumb.png".to_string());
        project.root_entries = vec![story_entry_with_paths("story-1", "Histoire 1")];

        let result = validate_project_for_generation(&project);
        match result {
            Ok(()) => {}
            Err(errors) => {
                assert!(
                    !crate::support::user_message::contains_code(
                        &errors,
                        "VALIDATION_FIELD_MISSING_MASCULINE"
                    ) && !crate::support::user_message::contains_code(
                        &errors,
                        "VALIDATION_FIELD_MISSING_FEMININE"
                    ),
                    "structure invalide alors qu'elle devrait passer : {}",
                    errors,
                );
            }
        }
    }

    #[test]
    fn parity_pack_missing_story_audio_fails() {
        // Equivalent JSON : pack_missing_story_audio. JS = fail, Rust = Err contenant "audio".
        let mut project = base_project("pack");
        project.root_audio = Some("valid/root.mp3".to_string());
        project.root_image = Some("valid/root.png".to_string());
        project.thumbnail_image = Some("valid/thumb.png".to_string());
        project.root_entries = vec![ProjectEntry {
            id: "story-1".to_string(),
            entry_type: "story".to_string(),
            name: "Histoire 1".to_string(),
            audio: None,
            item_audio: Some("valid/story1-title.mp3".to_string()),
            item_image: Some("valid/story1-title.png".to_string()),
            ..ProjectEntry::default()
        }];

        let errors = validate_project_for_generation(&project)
            .expect_err("projet sans audio histoire doit bloquer");
        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_FIELD_MISSING_MASCULINE"
            ) && crate::support::user_message::contains_code(&errors, "LABEL_PROJECT_AUDIO"),
            "Rust doit signaler l'audio manquant ; recu : {}",
            errors,
        );
    }

    #[test]
    fn parity_pack_empty_pack_fails() {
        // Equivalent JSON : pack_empty_pack. JS = fail (warning "emptyPack"),
        // Rust = Err contenant "aucune histoire" (cf. validate_pack_root).
        let mut project = base_project("pack");
        project.root_audio = Some("valid/root.mp3".to_string());
        project.root_image = Some("valid/root.png".to_string());
        project.thumbnail_image = Some("valid/thumb.png".to_string());
        project.root_entries = Vec::new();

        let errors = validate_project_for_generation(&project).expect_err("pack vide doit bloquer");
        assert!(
            crate::support::user_message::contains_code(&errors, "VALIDATION_PACK_STORIES_MISSING"),
            "Rust doit signaler le pack vide ; recu : {}",
            errors,
        );
    }

    #[test]
    fn a_simple_story_needs_only_its_audio_besides_the_root_media() {
        // L'éditeur simplifié range le titre audio et l'image à la racine :
        // l'histoire elle-même n'a ni audio titre ni image propres.
        let mut project = base_project("simple");
        project.root_audio = Some("valid/titre.mp3".to_string());
        project.root_image = Some("valid/image.png".to_string());
        project.root_entries = vec![ProjectEntry {
            id: "story-main".to_string(),
            entry_type: "story".to_string(),
            name: "Histoire principale".to_string(),
            audio: Some("valid/main.mp3".to_string()),
            ..ProjectEntry::default()
        }];
        assert_eq!(
            validate_project_for_generation_with_mode(&project, FileValidation::StructureOnly),
            Ok(())
        );
    }

    #[test]
    fn parity_simple_missing_root_audio_fails() {
        // Equivalent JSON : simple_missing_root_audio. JS = fail (warning audio intro),
        // Rust = Err contenant "Audio racine".
        let mut project = base_project("simple");
        project.root_audio = None;
        project.root_entries = vec![ProjectEntry {
            id: "story-main".to_string(),
            entry_type: "story".to_string(),
            name: "Histoire principale".to_string(),
            audio: Some("valid/main.mp3".to_string()),
            ..ProjectEntry::default()
        }];

        let errors = validate_project_for_generation(&project)
            .expect_err("simple sans audio racine doit bloquer");
        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_FIELD_MISSING_MASCULINE"
            ) && crate::support::user_message::contains_code(&errors, "LABEL_PROJECT_ROOT_AUDIO"),
            "Rust doit signaler l'audio racine manquant ; recu : {}",
            errors,
        );
    }

    // Le verdict de chaque cas de scripts/fixtures/validation-projects.json,
    // lu tel quel : le fichier que vérifie validationParity.test.mjs. Seuls les
    // réglages que la normalisation JS complète toujours sont posés ici.
    #[test]
    fn parity_fixtures_share_the_js_verdict() {
        let fixtures: serde_json::Value = serde_json::from_str(include_str!(
            "../../../scripts/fixtures/validation-projects.json"
        ))
        .expect("fichier de parité");
        for case in fixtures["cases"].as_array().expect("cas de parité") {
            let name = case["name"].as_str().expect("nom du cas");
            let mut project = case["project"].clone();
            let options = &mut project["globalOptions"];
            for key in ["autoNext", "nightMode"] {
                if options.get(key).is_none() {
                    options[key] = serde_json::Value::Bool(false);
                }
            }
            let project: Project = serde_json::from_value(project)
                .unwrap_or_else(|err| panic!("{name} : projet illisible : {err}"));
            let verdict = validate_project_structure_for_generation(&project);
            match case["expect"].as_str() {
                Some("ok") => assert!(verdict.is_ok(), "{name} : Rust refuse : {verdict:?}"),
                Some("fail") => assert!(verdict.is_err(), "{name} : Rust accepte"),
                other => panic!("{name} : verdict attendu inconnu {other:?}"),
            }
        }
    }

    // Dossier « Suite apres … » tel que le JS l'envoie : sans audio, écran
    // transparent. `flag` : `None` = champ absent (projet antérieur au drapeau),
    // `Some((clé, valeur))` = champ écrit sous cette clé.
    fn continuation_menu(
        id: &str,
        name: &str,
        flag: Option<(&str, serde_json::Value)>,
    ) -> ProjectEntry {
        let mut entry = serde_json::json!({
            "id": id,
            "type": "menu",
            "name": name,
            "audio": null,
            "image": null,
            "autoBlackImage": true,
            "children": [{
                "id": format!("{id}-suite"),
                "type": "story",
                "name": "Suite",
                "audio": "valid/story1.mp3",
                "itemAudio": "valid/story1-title.mp3",
                "itemImage": "valid/story1-title.png"
            }]
        });
        if let Some((key, value)) = flag {
            entry[key] = value;
        }
        serde_json::from_value(entry).expect("dossier de continuation")
    }

    fn continuation_verdict(menu: ProjectEntry) -> Result<(), String> {
        validate_project_structure_for_generation(&pack_project(vec![menu]))
    }

    fn imported_flag() -> Option<(&'static str, serde_json::Value)> {
        Some((
            "importedContinuation",
            serde_json::json!({ "sourceStoryId": "histoire", "sourceStoryName": "Histoire 1" }),
        ))
    }

    #[test]
    fn a_renamed_imported_continuation_stays_silent() {
        let menu = continuation_menu(
            "histoire-sequence-choice-fin",
            "Encore une ?",
            imported_flag(),
        );
        continuation_verdict(menu).expect("le drapeau suffit, quel que soit le nom");
    }

    #[test]
    fn an_imported_continuation_with_a_reassigned_id_stays_silent() {
        let menu = continuation_menu(
            "b66e077a-2f7c-4d1e-9a51-0c3f5e7d8a90",
            "Suite apres Histoire 1",
            imported_flag(),
        );
        continuation_verdict(menu).expect("le drapeau suffit, quel que soit l'identifiant");
    }

    #[test]
    fn a_menu_without_the_flag_needs_its_audio_whatever_its_name() {
        // La normalisation JS écrit toujours le champ : `null` pour un dossier ordinaire.
        let menu = continuation_menu(
            "histoire-sequence-choice-fin",
            "Suite apres Histoire 1",
            Some(("importedContinuation", serde_json::Value::Null)),
        );
        let errors = continuation_verdict(menu).expect_err("audio menu exigé comme en JS");
        assert!(crate::support::user_message::contains_code(
            &errors,
            "LABEL_PROJECT_MENU_AUDIO"
        ));
        assert!(
            crate::support::user_message::contains_code(
                &errors,
                "VALIDATION_FIELD_MISSING_MASCULINE"
            ),
            "{errors}"
        );
    }

    #[test]
    fn the_raw_import_flag_is_read_like_the_normalized_one() {
        let menu = continuation_menu(
            "a1b2",
            "Encore une ?",
            Some((
                "_importedContinuation",
                serde_json::json!({ "sourceStoryName": "Histoire 1" }),
            )),
        );
        continuation_verdict(menu).expect("`_importedContinuation` vaut le drapeau");
    }

    #[test]
    fn a_legacy_continuation_without_the_field_is_still_recognized() {
        // Projet antérieur au drapeau : l'identifiant et le nom restent le repli.
        let menu = continuation_menu(
            "histoire-sequence-choice-fin",
            "Suite apres Histoire 1",
            None,
        );
        continuation_verdict(menu).expect("repli des anciens projets");
    }

    #[test]
    fn project_root_entries_normalizes_imported_continuation_children() {
        let mut project = base_project("pack");
        project.root_entries = vec![ProjectEntry {
            id: "import-sequence-choice-1".to_string(),
            entry_type: "menu".to_string(),
            name: "Suite apres histoire".to_string(),
            children: vec![ProjectEntry {
                id: "child".to_string(),
                entry_type: "story".to_string(),
                name: "Child".to_string(),
                return_after_play: Some("story:child".to_string()),
                after_playback_sequence: vec![AfterPlaybackSequenceStep {
                    ok_choice_targets: vec!["story:child".to_string()],
                    home_target: Some("story:child".to_string()),
                    ..AfterPlaybackSequenceStep::default()
                }],
                after_playback_home_step: Some(AfterPlaybackSequenceStep {
                    ok_target: Some("story:child".to_string()),
                    ok_choice_targets: vec!["story:child".to_string()],
                    home_target: Some("story:child".to_string()),
                    ..AfterPlaybackSequenceStep::default()
                }),
                ..ProjectEntry::default()
            }],
            ..ProjectEntry::default()
        }];

        let entries = project_root_entries(&project);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].children[0].id, "import-sequence-choice-1-child");
        assert_eq!(
            entries[0].children[0].return_after_play.as_deref(),
            Some("story:import-sequence-choice-1-child")
        );
        assert_eq!(
            entries[0].children[0].after_playback_sequence[0].ok_choice_targets,
            vec!["story:import-sequence-choice-1-child".to_string()]
        );
        assert_eq!(
            entries[0].children[0].after_playback_sequence[0]
                .home_target
                .as_deref(),
            Some("story:import-sequence-choice-1-child")
        );
        let home_step = entries[0].children[0]
            .after_playback_home_step
            .as_ref()
            .expect("home step");
        assert_eq!(
            home_step.ok_target.as_deref(),
            Some("story:import-sequence-choice-1-child")
        );
        assert_eq!(
            home_step.ok_choice_targets,
            vec!["story:import-sequence-choice-1-child".to_string()]
        );
        assert_eq!(
            home_step.home_target.as_deref(),
            Some("story:import-sequence-choice-1-child")
        );
    }
}

#[cfg(test)]
#[path = "validation_activity_tests.rs"]
mod activity_tests;
