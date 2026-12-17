use crate::domain::project::BedtimeRitual;
use crate::native_pack::option_selection::OptionSelection;
use crate::native_pack::ritual::*;
use crate::support::user_message::{codes, UserMessage};

use super::super::*;
use super::core::StoryBuilder;
use super::transitions::*;

impl StoryBuilder<'_> {
    fn ritual_action(&mut self, targets: Vec<String>, selection: OptionSelection) -> Transition {
        let id = self.next_id();
        self.action_nodes.push(ActionNode {
            id: id.clone(),
            name: action_node_name(),
            action_type: Presence::Absent,
            group_id: Presence::Absent,
            options: named_option_targets(targets),
            position: no_authored_position(),
        });
        Transition {
            action_node: id,
            selection,
        }
    }

    pub(super) fn build_bedtime_ritual(
        &mut self,
        ritual: &BedtimeRitual,
        root_action: &str,
        root_index: usize,
    ) -> Result<String, String> {
        let report = self.report;
        let candidates = candidates(&report.project.entries, ritual);
        let count = effective_count(ritual.count, candidates.len()).ok_or_else(|| {
            UserMessage::new(codes::VALIDATION_RITUAL_CONFIGURATION).into_transport()
        })?;
        let home = transition(root_action, root_index);
        let goodbye = self.next_id();
        self.stage_nodes.push(StageNode {
            uuid: goodbye.clone(),
            name: Presence::Value(ritual.message.clone()),
            stage_type: Presence::Value(EXIT_STAGE_TYPE.into()),
            square_one: Presence::Value(false),
            group_id: Presence::Absent,
            audio: Presence::Value(self.asset_name(MESSAGE_AUDIO)?),
            image: Presence::Value(self.asset_name(MESSAGE_IMAGE)?),
            control_settings: Presence::Value(post_playback_prompt_controls()),
            home_transition: Presence::Value(home.clone()),
            ok_transition: Presence::Null,
            position: no_authored_position(),
        });
        let mut next = self.ritual_action(vec![goodbye], OptionSelection::fixed(0));
        for _ in 0..count {
            let mut targets = Vec::with_capacity(candidates.len());
            for candidate in &candidates {
                let id = self.next_id();
                let audio = self.asset_name(&candidate.role)?;
                targets.push(id.clone());
                self.push_entry_stage(
                    ENTRY_ID,
                    StageNode {
                        uuid: id,
                        name: Presence::Value(candidate.story.name.clone()),
                        stage_type: default_stage_type(),
                        square_one: Presence::Value(false),
                        group_id: Presence::Absent,
                        audio: Presence::Value(audio),
                        image: Presence::Null,
                        control_settings: Presence::Value(playback_controls()),
                        home_transition: Presence::Value(home.clone()),
                        ok_transition: Presence::Value(next.clone()),
                        position: no_authored_position(),
                    },
                );
            }
            next = self.ritual_action(targets, OptionSelection::Random);
        }
        let id = self.next_id();
        self.push_entry_stage(
            ENTRY_ID,
            StageNode {
                uuid: id.clone(),
                name: Presence::Value(ritual.title.clone()),
                stage_type: default_stage_type(),
                square_one: Presence::Value(false),
                group_id: Presence::Absent,
                audio: Presence::Value(self.asset_name(TITLE_AUDIO)?),
                image: Presence::Value(self.asset_name(TITLE_IMAGE)?),
                control_settings: Presence::Value(ControlSettings::authored(
                    true, true, true, false, false,
                )),
                home_transition: Presence::Null,
                ok_transition: Presence::Value(next),
                position: no_authored_position(),
            },
        );
        Ok(id)
    }
}
