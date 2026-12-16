//! Parité des trois éditeurs : le même son, passé par Simplifié, par les menus
//! et par le graphe, donne les mêmes octets audio. Aucune attente figée : les
//! sorties des éditeurs se comparent entre elles.

use std::collections::BTreeSet;

use super::config::{Config, Setting};
use super::inputs::{Input, Kind};
use super::record::Record;
use super::routes::{self, Session};
use super::witnesses::{self, Ctx};
use crate::domain::project::SilenceMode;
use crate::support::ffmpeg::get_ffmpeg_path;

/// Les empreintes distinctes des membres audio d'un enregistrement.
fn fingerprints(record: &Record) -> BTreeSet<String> {
    record.members.iter().map(|m| m.sha256.clone()).collect()
}

#[test]
fn the_three_editors_deliver_the_same_audio_bytes() {
    let Ok(ffmpeg) = get_ffmpeg_path() else {
        eprintln!("[oracle] parité des trois éditeurs non exécutée : ffmpeg non résolu");
        return;
    };
    let dir = std::env::temp_dir().join(format!(
        "ss_oracle_parity_{}_{}",
        std::process::id(),
        crate::support::ffmpeg::now_millis()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let session = Session::new(Config::for_test(&dir), ffmpeg.clone()).unwrap();
    let ctx = Ctx {
        ffmpeg: &ffmpeg,
        scratch: &dir,
    };
    let settings = [
        Setting::DEFAULT,
        Setting {
            mode: SilenceMode::Off,
            harmonize: false,
        },
    ];
    let mut compared = 0;
    for spec in witnesses::specs().into_iter().filter(|spec| {
        [
            "short-350ms-edges",
            "wav-mono-44k",
            "wav-stereo-44k",
            "loud-clipped",
            "quiet-45",
        ]
        .contains(&spec.id)
    }) {
        let path = dir.join(spec.file);
        (spec.build)(&ctx, &path).unwrap();
        let input = Input {
            id: format!("t:{}", spec.id),
            family: "temoin".into(),
            kind: Kind::Sound,
            path,
            second: None,
            wide: false,
        };
        for setting in settings {
            let menus = routes::capture(&session, "menus", &input, setting);
            let simple = routes::capture(&session, "simple", &input, setting);
            let graph = routes::capture(&session, "graphe", &input, setting);
            // Ces cinq témoins sont lisibles : aucun éditeur ne doit les refuser
            // (sinon une régression qui les ferait refuser passerait inaperçue).
            assert!(
                !menus
                    .iter()
                    .chain(&simple)
                    .chain(&graph)
                    .any(|record| record.refusal.is_some()),
                "{} {} : un éditeur refuse un témoin lisible",
                input.id,
                setting.name()
            );
            // Le graphe porte le seul son ; les menus et le Simplifié y ajoutent le son
            // de remplissage des deux autres rôles. Le son éprouvé doit donc figurer,
            // octet pour octet, dans chaque rôle des deux éditeurs par menus, qui
            // livrent par ailleurs exactement les mêmes membres.
            let sound = fingerprints(&graph[0]);
            assert_eq!(sound.len(), 1, "{} : un membre au graphe", input.id);
            assert_eq!((menus.len(), simple.len()), (3, 2));
            // Les rôles que le Simplifié connaît (menu, histoire) se comparent un à un.
            for by_simple in &simple {
                let by_menus = menus
                    .iter()
                    .find(|record| record.role == by_simple.role)
                    .expect("même rôle par menus");
                assert_eq!(
                    fingerprints(by_menus),
                    fingerprints(by_simple),
                    "{} {} {} : Simplifié diffère des menus",
                    input.id,
                    setting.name(),
                    by_menus.role
                );
            }
            for by_menus in &menus {
                assert!(
                    sound.is_subset(&fingerprints(by_menus)),
                    "{} {} {} : le graphe diffère des menus",
                    input.id,
                    setting.name(),
                    by_menus.role
                );
            }
            compared += 1;
        }
    }
    assert_eq!(compared, 10, "cinq témoins × deux réglages");
    let _ = std::fs::remove_dir_all(dir);
}
