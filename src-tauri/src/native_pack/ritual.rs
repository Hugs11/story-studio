use crate::domain::project::BedtimeRitual;

use super::{scoped_label_id, CanonicalEntry, CanonicalStory};

pub(crate) const MAX_COPIES: usize = 500;
pub(crate) const EXIT_STAGE_TYPE: &str = "story-studio-ritual-exit";
pub(crate) const ENTRY_ID: &str = "story-studio-bedtime-ritual";
pub(crate) const TITLE_AUDIO: &str = "ritual/titleAudio";
pub(crate) const TITLE_IMAGE: &str = "ritual/titleImage";
pub(crate) const MESSAGE_AUDIO: &str = "ritual/messageAudio";
pub(crate) const MESSAGE_IMAGE: &str = "ritual/messageImage";

pub(crate) struct Candidate<'a> {
    pub(crate) story: &'a CanonicalStory,
    pub(crate) role: String,
}

/// Traverses the authored root tree in menu order. Imported packs and shared
/// navigation-only entries are outside this pool.
pub(crate) fn candidates<'a>(
    entries: &'a [CanonicalEntry],
    ritual: &BedtimeRitual,
) -> Vec<Candidate<'a>> {
    fn collect<'a>(
        entries: &'a [CanonicalEntry],
        prefix: &str,
        scope: Option<&str>,
        candidates: &mut Vec<Candidate<'a>>,
    ) {
        for entry in entries {
            match entry {
                CanonicalEntry::Menu(menu) => collect(
                    &menu.children,
                    &scoped_label_id(prefix, &menu.id, &menu.name),
                    scope.filter(|id| *id != menu.id.as_str()),
                    candidates,
                ),
                CanonicalEntry::Story(story) if scope.is_none() && story.audio.is_some() => {
                    candidates.push(Candidate {
                        story,
                        role: format!(
                            "{}/storyAudio",
                            scoped_label_id(prefix, &story.id, &story.name)
                        ),
                    });
                    if candidates.len() == MAX_COPIES {
                        return;
                    }
                }
                _ => {}
            }
            if candidates.len() == MAX_COPIES {
                return;
            }
        }
    }

    let mut result = Vec::new();
    collect(
        entries,
        "root",
        ritual.source_menu_id.as_deref(),
        &mut result,
    );
    result
}

pub(crate) fn effective_count(requested: usize, candidates: usize) -> Option<usize> {
    if candidates == 0 || !(1..=10).contains(&requested) {
        return None;
    }
    Some(requested.min(MAX_COPIES / candidates.min(MAX_COPIES)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::project::Project;
    use crate::native_pack::{canonicalize_project, recipe, simulation, OptionSelection, Presence};
    use serde_json::json;

    fn project(count: usize, source: Option<&str>, enabled: bool) -> Project {
        serde_json::from_value(json!({
            "name": "Histoires", "projectType": "pack",
            "rootAudio": "/medias/accueil.mp3", "rootImage": "/medias/accueil.png",
            "rootEntries": [
                {"id": "outside", "type": "story", "name": "Hors dossier", "audio": "/medias/hors.mp3"},
                {"id": "calm", "type": "menu", "name": "Histoires calmes", "audio": "/medias/calmes.mp3",
                 "image": "/medias/calmes.png", "children": [
                    {"id": "fox", "type": "story", "name": "Renard", "audio": "/medias/renard.mp3"},
                    {"id": "nested", "type": "menu", "name": "Sous-dossier", "audio": "/medias/menu.mp3",
                     "image": "/medias/menu.png", "children": [
                        {"id": "boat", "type": "story", "name": "Bateau", "audio": "/medias/bateau.mp3"}
                    ]}
                ]}
            ],
            "globalOptions": {
                "autoNext": false, "nightMode": true,
                "ritual": {
                    "enabled": enabled, "count": count, "sourceMenuId": source,
                    "title": "Le rituel du soir", "message": "Bonne nuit",
                    "titleAudio": "/medias/rituel.mp3", "titleImage": "/medias/rituel.png",
                    "messageAudio": "/medias/nuit.mp3", "messageImage": "/medias/nuit.png"
                }
            }
        })).expect("projet rituel")
    }

    #[test]
    fn ritual_projection_and_recipe_follow_the_same_pool_and_exit() {
        for count in [1, 3, 10] {
            let source = project(count, Some("calm"), true);
            let canonical = canonicalize_project(&source);
            let projection = simulation::project_story_for_simulation(&source).expect("projection");
            let doc = &projection.story;
            let stage = |id: &str| {
                doc.stage_nodes
                    .iter()
                    .find(|stage| stage.uuid == id)
                    .unwrap()
            };
            let action = |id: &str| {
                doc.action_nodes
                    .iter()
                    .find(|action| action.id == id)
                    .unwrap()
            };
            let entry = doc
                .stage_nodes
                .iter()
                .find(|stage| stage.is_square_one())
                .unwrap();
            let root = action(&entry.ok_transition.value().unwrap().action_node);
            let options = &root.options;
            let ritual = stage(options.last().unwrap().as_deref().unwrap());
            assert_eq!(ritual.name.value().unwrap(), "Le rituel du soir");
            let mut next = ritual.ok_transition.value().unwrap();
            for _ in 0..count {
                assert_eq!(next.selection, OptionSelection::Random);
                let selected = &action(&next.action_node).options;
                let candidates = selected
                    .iter()
                    .map(|id| stage(id.as_deref().unwrap()))
                    .collect::<Vec<_>>();
                assert_eq!(
                    candidates
                        .iter()
                        .map(|stage| stage.name.value().unwrap().as_str())
                        .collect::<Vec<_>>(),
                    ["Renard", "Bateau"]
                );
                next = candidates[0].ok_transition.value().unwrap();
                for copy in &candidates {
                    assert_eq!(copy.ok_transition.value(), Some(next));
                    let home = copy.home_transition.value().unwrap();
                    assert_eq!(home.action_node, root.id);
                    assert_eq!(home.selection, OptionSelection::fixed(options.len() - 1));
                    let controls = copy.control_settings.value().unwrap();
                    assert!(controls.autoplay() && controls.pause() && !controls.ok());
                    let audio = copy.audio.value().unwrap();
                    assert_eq!(
                        doc.stage_nodes
                            .iter()
                            .filter(|stage| stage.audio.value() == Some(audio))
                            .count(),
                        count + 1
                    );
                }
            }
            assert_eq!(next.selection, OptionSelection::fixed(0));
            let goodbye = stage(action(&next.action_node).options[0].as_deref().unwrap());
            assert_eq!(goodbye.stage_type.value().unwrap(), EXIT_STAGE_TYPE);
            assert!(matches!(goodbye.ok_transition, Presence::Null));
            assert!(doc.night_mode_available.value().copied().unwrap());

            let recipe = recipe::adapt(&source, &canonical).expect("recette");
            let restored = recipe::reconstruct(&recipe, |role| Some(format!("/fixtures/{role}")))
                .expect("réouverture");
            let restored = canonicalize_project(&restored);
            let config = restored.options.ritual.as_ref().unwrap();
            assert_eq!(config.count, count);
            assert_eq!(candidates(&restored.entries, config).len(), 2);
            assert!(recipe::build_role_model(&recipe).is_some());
        }
    }

    #[test]
    fn disabled_ritual_leaves_no_stage_media_or_recipe_option() {
        let project = project(3, None, false);
        let canonical = canonicalize_project(&project);
        assert!(canonical.options.ritual.is_none());
        let projection = simulation::project_story_for_simulation(&project).unwrap();
        assert!(projection
            .media
            .iter()
            .all(|asset| !asset.role.starts_with("ritual/")));
        assert!(projection
            .story
            .stage_nodes
            .iter()
            .all(|stage| stage.stage_type.as_deref() != Some(EXIT_STAGE_TYPE)));
        assert!(recipe::adapt(&project, &canonical)
            .unwrap()
            .settings
            .ritual
            .is_none());
    }

    #[test]
    fn invalid_source_and_copy_budget_are_checked() {
        assert!(
            simulation::project_story_for_simulation(&project(3, Some("supprime"), true)).is_err()
        );
        assert_eq!(effective_count(10, 125), Some(4));
        assert_eq!(effective_count(10, 600), Some(1));
        assert_eq!(effective_count(11, 12), None);
        assert_eq!(effective_count(3, 0), None);
    }
}
