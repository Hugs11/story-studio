//! Menus et Simplifié : décisions et refus attendus, relevés sur le code de `b87db144`
//! (avant la bascule des menus sur l'analyse d'un son), par `git archive b87db144`
//! (jamais le code modifié). Le même test reste vert après : copie ou encodage, avis
//! (code, gain, niveau initial et limitation à pleine précision, niveau final arrondi
//! au dixième), chaîne de filtres de l'encodage, refus (code), pour trois modes de
//! silence, l'harmonisation coupée ou non, et deux réglages de durée (symétrique et
//! asymétrique), sur les 30 témoins partagés. Les octets encodés ne sont pas comparés
//! (ils dépendent de la version de l'encodeur) ; les arguments d'encodage le sont. Le
//! niveau final est mesuré sur le MP3 encodé : sa pleine précision est prouvée, sur
//! chaque machine, par la parité de l'analyse d'un son. Les octets copiés sont
//! comparés au niveau du pack par `menus_pack.rs`.
//!
//! Les témoins aac, opus et MP3 sont encodés avec perte par le ffmpeg de chaque machine :
//! leurs positions de bord (`atrim=start=…`) bougent avec l'encodeur. La table a été
//! relevée avec le ffmpeg dont l'empreinte est `REFERENCE_FFMPEG_SHA256` ; avec celui-là
//! tout est comparé en entier. Avec un autre, pour ces témoins, seule la suite des noms de
//! filtres l'est (les décisions, avis et refus restent comparés en entier), de même que
//! tous les témoins PCM et FLAC, dont la source est identique partout.

use super::*;
use crate::domain::project::SilenceMode;
use crate::native_pack::assets::audio::{
    encode_filters_seen, menus_single_sound_for_tests, mp3_encode_args, AudioPreparation,
};
use crate::native_pack::CanonicalOptions;
use crate::sound_oracle::witnesses::shared_set;
use crate::support::user_message::{MessageLabel, UserMessage};

const IDS: [&str; 30] = [
    "short-350ms-edges",
    "short-350ms-bare",
    "window-partial",
    "silence-total",
    "near-silent",
    "edges-missing",
    "wav-mono-44k",
    "wav-stereo-44k",
    "wav-51-48k",
    "aac-stereo-44k",
    "multi-stream",
    "mp3-mono-44k-conforming",
    "empty-0b",
    "random-bytes",
    "truncated-header",
    "mp3-damaged-middle",
    "loud-clipped",
    "quiet-45",
    "dynamic-near-ceiling",
    "best-effort",
    "lufs-m20.0",
    "lufs-m10.5",
    "flac-stereo-44k",
    "window-single",
    "wav-stereo-48k",
    "opus-48k",
    "lufs-m20.5",
    "lufs-m19.5",
    "lufs-m10.0",
    "lufs-m9.5",
];

const MODES: [(&str, SilenceMode); 3] = [
    ("off", SilenceMode::Off),
    ("add", SilenceMode::Add),
    ("norm", SilenceMode::Normalize),
];

const SILENCES: [(&str, f64, f64); 2] = [("sym", 0.4, 0.4), ("asym", 0.0, 1.2)];

fn outcome(
    ffmpeg: &Path,
    id: &str,
    mode: SilenceMode,
    harmonize: bool,
    (lead, trail): (f64, f64),
    dir: &Path,
) -> String {
    let item = shared_set()
        .iter()
        .find(|item| item.id == id)
        .unwrap_or_else(|| panic!("témoin inconnu : {id}"));
    assert!(item.failure.is_none(), "témoin {id} non reproduit");
    let options = CanonicalOptions {
        silence_mode: mode,
        harmonize_loudness: harmonize,
        ..Default::default()
    };
    match menus_single_sound_for_tests(
        item.path.to_str().unwrap(),
        ffmpeg,
        dir,
        &options,
        lead,
        trail,
        ("storyAudio", MessageLabel::data("Titre")),
    ) {
        Ok(done) => {
            let kind = match done.preparation {
                AudioPreparation::Verbatim { .. } => "copy",
                AudioPreparation::Encoded { .. } => "encode",
            };
            let warnings: Vec<String> = done
                .warnings
                .iter()
                .map(|w| {
                    format!(
                        "{}:{:?}:{:?}:{:?}:{:?}",
                        w.code,
                        w.gain_db,
                        w.initial_integrated_lufs,
                        // Mesuré sur le MP3 encodé : arrondi au dixième de LU (la précision
                        // montrée à l'auteur), car il dépend de l'encodeur de chaque build.
                        w.final_integrated_lufs.map(|level| format!("{level:.1}")),
                        w.expected_limiting_db
                    )
                })
                .collect();
            let filters = match done.preparation {
                AudioPreparation::Encoded { .. } => {
                    format!(" filters={}", encode_filters_seen().unwrap_or_default())
                }
                AudioPreparation::Verbatim { .. } => String::new(),
            };
            format!("{kind} [{}]{filters}", warnings.join(","))
        }
        Err(message) => format!("refused {}", UserMessage::from(message).code),
    }
}

fn table(ffmpeg: &Path) -> Vec<String> {
    let scratch = Scratch::new("menus-law");
    let mut lines = Vec::new();
    for id in IDS {
        for (name, mode) in MODES {
            for harmonize in [false, true] {
                for (silence, lead, trail) in SILENCES {
                    let dir = scratch
                        .root
                        .join(format!("{id}-{name}-{harmonize}-{silence}"));
                    std::fs::create_dir_all(&dir).unwrap();
                    lines.push(format!(
                        "{id}|{name}|{harmonize}|{silence} => {}",
                        outcome(ffmpeg, id, mode, harmonize, (lead, trail), &dir)
                    ));
                }
            }
        }
    }
    lines
}

#[test]
#[ignore = "relevé : à lancer sur le code d'avant (git archive b87db144) pour produire la table"]
fn print_menus_table() {
    let Some(ffmpeg) = ffmpeg_or_skip("menus_law_print") else {
        return;
    };
    for line in table(&ffmpeg) {
        println!("ROW|{line}");
    }
}

#[test]
fn the_encoding_arguments_are_todays() {
    let args = mp3_encode_args(Path::new("in"), Path::new("out"), "FILTERS");
    assert_eq!(args[0], "-y");
    assert_eq!(args[args.len() - 3], "-f");
    assert_eq!(args[args.len() - 2], "mp3");
    assert_eq!(args[args.len() - 1], "out");
    let joined = args.join(" ");
    assert!(joined.contains("-c:a libmp3lame -q:a 5 -map_metadata -1 -id3v2_version 0 -map"));
    assert!(joined.contains("-af FILTERS -f mp3 out"));
}

/// Empreinte SHA-256 du ffmpeg du relevé (Windows x64, 8.1 essentials gyan.dev, celui de
/// `src-tauri/tools/ffmpeg.exe`) : c'est avec lui que les positions de bord des témoins
/// encodés avec perte ont été prises.
const REFERENCE_FFMPEG_SHA256: &str =
    "1a65d5b0b10d8d9a81d2824a3538046a40ed3607c906b335a166add87613f705";

/// Témoins encodés avec perte (aac, libopus, libmp3lame) par le ffmpeg de chaque machine :
/// `shared_set()` les régénère quand l'outil change.
const LOSSY_IDS: [&str; 5] = [
    "aac-stereo-44k",
    "multi-stream",
    "opus-48k",
    "mp3-mono-44k-conforming",
    "mp3-damaged-middle",
];

fn ffmpeg_sha256(ffmpeg: &Path) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(std::fs::read(ffmpeg).unwrap()))
}

/// Les filtres d'une ligne ramenés à la suite de leurs noms, sans leurs nombres.
fn filter_steps(line: &str) -> String {
    let Some((_, filters)) = line.split_once(" filters=") else {
        return String::new();
    };
    filters
        .split(',')
        .map(|filter| filter.split('=').next().unwrap_or_default())
        .collect::<Vec<_>>()
        .join(",")
}

/// Compare la table obtenue à l'attendue. Avec le ffmpeg du relevé, tout est comparé en
/// entier. Avec un autre, les positions de bord des témoins avec perte dépendent de
/// l'encodeur : pour eux, tout le reste de la ligne (copie ou encodage, avis, refus) est
/// comparé en entier, et les filtres seulement par la suite de leurs étapes.
fn compare_table(got: &[String], wanted: &[&str], reference_ffmpeg: bool) -> Result<(), String> {
    if got.len() != wanted.len() {
        return Err(format!(
            "{} lignes pour {} attendues",
            got.len(),
            wanted.len()
        ));
    }
    for (got, wanted) in got.iter().zip(wanted) {
        let wanted = wanted.trim();
        if got == wanted {
            continue;
        }
        let lossy = LOSSY_IDS.iter().any(|id| {
            got.strip_prefix(id)
                .is_some_and(|rest| rest.starts_with('|'))
        });
        let head = |line: &str| {
            line.split(" filters=")
                .next()
                .unwrap_or_default()
                .to_owned()
        };
        if reference_ffmpeg
            || !lossy
            || head(got) != head(wanted)
            || filter_steps(got) != filter_steps(wanted)
        {
            return Err(format!(
                "obtenu  : {got}
attendu : {wanted}"
            ));
        }
    }
    Ok(())
}

#[test]
fn menus_and_simple_decisions_and_refusals_are_unchanged() {
    let Some(ffmpeg) = ffmpeg_or_skip("menus_law") else {
        return;
    };
    let got = table(&ffmpeg);
    let wanted: Vec<&str> = EXPECTED
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    let reference = ffmpeg_sha256(&ffmpeg) == REFERENCE_FFMPEG_SHA256;
    if !reference {
        eprintln!("[menus_law] autre ffmpeg que celui du relevé : filtres des témoins avec perte comparés par étapes");
    }
    if let Err(difference) = compare_table(&got, &wanted, reference) {
        panic!("{difference}");
    }
}

#[test]
fn another_ffmpeg_compares_the_filter_steps_of_lossy_witnesses_only() {
    let line = "opus-48k|norm|false|sym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,aformat=channel_layouts=mono";
    let moved = line.replace("0.364", "0.365");
    let wanted = [line];
    // Même ffmpeg : le moindre nombre compte.
    assert!(compare_table(std::slice::from_ref(&moved), &wanted, true).is_err());
    // Autre ffmpeg : un bord déplacé passe, pas une étape manquante ou changée.
    assert!(compare_table(std::slice::from_ref(&moved), &wanted, false).is_ok());
    let missing = moved.replace(",areverse", "");
    assert!(compare_table(&[missing], &wanted, false).is_err());
    let reordered = moved.replace("areverse,aformat", "aformat,areverse");
    assert!(compare_table(&[reordered], &wanted, false).is_err());
    // Une décision ou un avis différent échoue aussi.
    let warned = moved.replace("encode []", "encode [AUDIO_SILENT_KEPT:0.0:None:None:0.0]");
    assert!(compare_table(&[warned], &wanted, false).is_err());
    let copied = "opus-48k|norm|false|sym => copy []";
    assert!(compare_table(&[copied.into()], &wanted, false).is_err());
    // Un témoin PCM reste comparé en entier avec n'importe quel ffmpeg.
    let pcm = "wav-mono-44k|norm|false|sym => encode [] filters=atrim=start=0.1,areverse";
    let pcm_moved = pcm.replace("0.1", "0.2");
    assert!(compare_table(&[pcm_moved], &[pcm], false).is_err());
    assert!(compare_table(&[pcm.into()], &[pcm], false).is_ok());
}

const EXPECTED: &str = r#"
short-350ms-edges|off|false|sym => encode [] filters=aformat=channel_layouts=mono
short-350ms-edges|off|false|asym => encode [] filters=aformat=channel_layouts=mono
short-350ms-edges|off|true|sym => encode [] filters=aformat=channel_layouts=mono
short-350ms-edges|off|true|asym => encode [] filters=aformat=channel_layouts=mono
short-350ms-edges|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-edges|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
short-350ms-edges|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-edges|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
short-350ms-edges|norm|false|sym => encode [] filters=atrim=start=0.07288,asetpts=PTS-STARTPTS,areverse,atrim=start=0.096099,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-edges|norm|false|asym => encode [] filters=atrim=start=0.07288,asetpts=PTS-STARTPTS,areverse,atrim=start=0.096099,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
short-350ms-edges|norm|true|sym => encode [] filters=atrim=start=0.07288,asetpts=PTS-STARTPTS,areverse,atrim=start=0.096099,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-edges|norm|true|asym => encode [] filters=atrim=start=0.07288,asetpts=PTS-STARTPTS,areverse,atrim=start=0.096099,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
short-350ms-bare|off|false|sym => encode [] filters=aformat=channel_layouts=mono
short-350ms-bare|off|false|asym => encode [] filters=aformat=channel_layouts=mono
short-350ms-bare|off|true|sym => encode [] filters=aformat=channel_layouts=mono
short-350ms-bare|off|true|asym => encode [] filters=aformat=channel_layouts=mono
short-350ms-bare|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-bare|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
short-350ms-bare|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-bare|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
short-350ms-bare|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-bare|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
short-350ms-bare|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
short-350ms-bare|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
window-partial|off|false|sym => encode [] filters=aformat=channel_layouts=mono
window-partial|off|false|asym => encode [] filters=aformat=channel_layouts=mono
window-partial|off|true|sym => encode [] filters=aformat=channel_layouts=mono
window-partial|off|true|asym => encode [] filters=aformat=channel_layouts=mono
window-partial|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-partial|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
window-partial|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-partial|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
window-partial|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-partial|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
window-partial|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-partial|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
silence-total|off|false|sym => encode [] filters=aformat=channel_layouts=mono
silence-total|off|false|asym => encode [] filters=aformat=channel_layouts=mono
silence-total|off|true|sym => encode [AUDIO_SILENT_KEPT:0.0:None:None:0.0] filters=aformat=channel_layouts=mono
silence-total|off|true|asym => encode [AUDIO_SILENT_KEPT:0.0:None:None:0.0] filters=aformat=channel_layouts=mono
silence-total|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
silence-total|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
silence-total|add|true|sym => encode [AUDIO_SILENT_KEPT:0.0:None:None:0.0] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
silence-total|add|true|asym => encode [AUDIO_SILENT_KEPT:0.0:None:None:0.0] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
silence-total|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
silence-total|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
silence-total|norm|true|sym => encode [AUDIO_SILENT_KEPT:0.0:None:None:0.0] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
silence-total|norm|true|asym => encode [AUDIO_SILENT_KEPT:0.0:None:None:0.0] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
near-silent|off|false|sym => encode [] filters=aformat=channel_layouts=mono
near-silent|off|false|asym => encode [] filters=aformat=channel_layouts=mono
near-silent|off|true|sym => encode [AUDIO_NEAR_MUTE_BOOST:56.0:Some(-70.0):Some("-33.1"):0.0] filters=aformat=channel_layouts=mono,volume=56dB
near-silent|off|true|asym => encode [AUDIO_NEAR_MUTE_BOOST:56.0:Some(-70.0):Some("-33.1"):0.0] filters=aformat=channel_layouts=mono,volume=56dB
near-silent|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
near-silent|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
near-silent|add|true|sym => encode [AUDIO_NEAR_MUTE_BOOST:56.0:Some(-70.0):Some("-33.7"):0.0] filters=aformat=channel_layouts=mono,volume=56dB,adelay=400,apad=pad_dur=0.4
near-silent|add|true|asym => encode [AUDIO_NEAR_MUTE_BOOST:56.0:Some(-70.0):Some("-32.8"):0.0] filters=aformat=channel_layouts=mono,volume=56dB,apad=pad_dur=1.2
near-silent|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
near-silent|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
near-silent|norm|true|sym => encode [AUDIO_NEAR_MUTE_BOOST:56.0:Some(-70.0):Some("-33.7"):0.0] filters=aformat=channel_layouts=mono,volume=56dB,adelay=400,apad=pad_dur=0.4
near-silent|norm|true|asym => encode [AUDIO_NEAR_MUTE_BOOST:56.0:Some(-70.0):Some("-32.8"):0.0] filters=aformat=channel_layouts=mono,volume=56dB,apad=pad_dur=1.2
edges-missing|off|false|sym => encode [] filters=aformat=channel_layouts=mono
edges-missing|off|false|asym => encode [] filters=aformat=channel_layouts=mono
edges-missing|off|true|sym => encode [] filters=aformat=channel_layouts=mono
edges-missing|off|true|asym => encode [] filters=aformat=channel_layouts=mono
edges-missing|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
edges-missing|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
edges-missing|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
edges-missing|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
edges-missing|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
edges-missing|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
edges-missing|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
edges-missing|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-mono-44k|off|false|sym => encode [] filters=aformat=channel_layouts=mono
wav-mono-44k|off|false|asym => encode [] filters=aformat=channel_layouts=mono
wav-mono-44k|off|true|sym => encode [] filters=aformat=channel_layouts=mono
wav-mono-44k|off|true|asym => encode [] filters=aformat=channel_layouts=mono
wav-mono-44k|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-mono-44k|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-mono-44k|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-mono-44k|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-mono-44k|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-mono-44k|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-mono-44k|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-mono-44k|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-stereo-44k|off|false|sym => encode [] filters=aformat=channel_layouts=mono
wav-stereo-44k|off|false|asym => encode [] filters=aformat=channel_layouts=mono
wav-stereo-44k|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB
wav-stereo-44k|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB
wav-stereo-44k|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-stereo-44k|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-stereo-44k|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB,adelay=400,apad=pad_dur=0.4
wav-stereo-44k|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB,apad=pad_dur=1.2
wav-stereo-44k|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-stereo-44k|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-stereo-44k|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=3.8dB,adelay=400,apad=pad_dur=0.4
wav-stereo-44k|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=3.8dB,apad=pad_dur=1.2
wav-51-48k|off|false|sym => encode [] filters=aformat=channel_layouts=mono
wav-51-48k|off|false|asym => encode [] filters=aformat=channel_layouts=mono
wav-51-48k|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=15.4dB
wav-51-48k|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=15.4dB
wav-51-48k|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-51-48k|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-51-48k|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=15.4dB,adelay=400,apad=pad_dur=0.4
wav-51-48k|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=15.4dB,apad=pad_dur=1.2
wav-51-48k|norm|false|sym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-51-48k|norm|false|asym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-51-48k|norm|true|sym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=15.4dB,adelay=400,apad=pad_dur=0.4
wav-51-48k|norm|true|asym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=15.4dB,apad=pad_dur=1.2
aac-stereo-44k|off|false|sym => encode [] filters=aformat=channel_layouts=mono
aac-stereo-44k|off|false|asym => encode [] filters=aformat=channel_layouts=mono
aac-stereo-44k|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=2dB
aac-stereo-44k|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=2dB
aac-stereo-44k|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
aac-stereo-44k|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
aac-stereo-44k|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=2dB,adelay=400,apad=pad_dur=0.4
aac-stereo-44k|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=2dB,apad=pad_dur=1.2
aac-stereo-44k|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
aac-stereo-44k|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
aac-stereo-44k|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=2dB,adelay=400,apad=pad_dur=0.4
aac-stereo-44k|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=2dB,apad=pad_dur=1.2
multi-stream|off|false|sym => encode [] filters=aformat=channel_layouts=mono
multi-stream|off|false|asym => encode [] filters=aformat=channel_layouts=mono
multi-stream|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=2dB
multi-stream|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=2dB
multi-stream|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
multi-stream|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
multi-stream|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=2dB,adelay=400,apad=pad_dur=0.4
multi-stream|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=2dB,apad=pad_dur=1.2
multi-stream|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
multi-stream|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
multi-stream|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=2dB,adelay=400,apad=pad_dur=0.4
multi-stream|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=2dB,apad=pad_dur=1.2
mp3-mono-44k-conforming|off|false|sym => copy []
mp3-mono-44k-conforming|off|false|asym => copy []
mp3-mono-44k-conforming|off|true|sym => copy []
mp3-mono-44k-conforming|off|true|asym => copy []
mp3-mono-44k-conforming|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
mp3-mono-44k-conforming|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
mp3-mono-44k-conforming|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
mp3-mono-44k-conforming|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
mp3-mono-44k-conforming|norm|false|sym => copy []
mp3-mono-44k-conforming|norm|false|asym => encode [] filters=atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.39796,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
mp3-mono-44k-conforming|norm|true|sym => copy []
mp3-mono-44k-conforming|norm|true|asym => encode [] filters=atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.39796,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
empty-0b|off|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|off|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|off|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|off|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|add|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|add|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|add|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|add|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|norm|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|norm|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|norm|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
empty-0b|norm|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|off|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|off|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|off|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|off|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|add|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|add|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|add|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|add|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|norm|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|norm|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|norm|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
random-bytes|norm|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|off|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|off|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|off|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|off|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|add|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|add|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|add|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|add|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|norm|false|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|norm|false|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|norm|true|sym => refused GENERATION_AUDIO_CONTENT_REFUSED
truncated-header|norm|true|asym => refused GENERATION_AUDIO_CONTENT_REFUSED
mp3-damaged-middle|off|false|sym => encode [] filters=aformat=channel_layouts=mono
mp3-damaged-middle|off|false|asym => encode [] filters=aformat=channel_layouts=mono
mp3-damaged-middle|off|true|sym => encode [] filters=aformat=channel_layouts=mono
mp3-damaged-middle|off|true|asym => encode [] filters=aformat=channel_layouts=mono
mp3-damaged-middle|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
mp3-damaged-middle|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
mp3-damaged-middle|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
mp3-damaged-middle|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
mp3-damaged-middle|norm|false|sym => encode [] filters=atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
mp3-damaged-middle|norm|false|asym => encode [] filters=atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
mp3-damaged-middle|norm|true|sym => encode [] filters=atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
mp3-damaged-middle|norm|true|asym => encode [] filters=atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
loud-clipped|off|false|sym => encode [] filters=aformat=channel_layouts=mono
loud-clipped|off|false|asym => encode [] filters=aformat=channel_layouts=mono
loud-clipped|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-12.2dB
loud-clipped|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-12.2dB
loud-clipped|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
loud-clipped|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
loud-clipped|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-12.2dB,adelay=400,apad=pad_dur=0.4
loud-clipped|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-12.2dB,apad=pad_dur=1.2
loud-clipped|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
loud-clipped|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
loud-clipped|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=-12.2dB,adelay=400,apad=pad_dur=0.4
loud-clipped|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=-12.2dB,apad=pad_dur=1.2
quiet-45|off|false|sym => encode [] filters=aformat=channel_layouts=mono
quiet-45|off|false|asym => encode [] filters=aformat=channel_layouts=mono
quiet-45|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=31dB
quiet-45|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=31dB
quiet-45|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
quiet-45|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
quiet-45|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=31dB,adelay=400,apad=pad_dur=0.4
quiet-45|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=31dB,apad=pad_dur=1.2
quiet-45|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
quiet-45|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
quiet-45|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=31dB,adelay=400,apad=pad_dur=0.4
quiet-45|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=31dB,apad=pad_dur=1.2
dynamic-near-ceiling|off|false|sym => encode [] filters=aformat=channel_layouts=mono
dynamic-near-ceiling|off|false|asym => encode [] filters=aformat=channel_layouts=mono
dynamic-near-ceiling|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-6.4dB
dynamic-near-ceiling|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-6.4dB
dynamic-near-ceiling|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
dynamic-near-ceiling|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
dynamic-near-ceiling|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-6.4dB,adelay=400,apad=pad_dur=0.4
dynamic-near-ceiling|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-6.4dB,apad=pad_dur=1.2
dynamic-near-ceiling|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
dynamic-near-ceiling|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
dynamic-near-ceiling|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=-6.4dB,adelay=400,apad=pad_dur=0.4
dynamic-near-ceiling|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=-6.4dB,apad=pad_dur=1.2
best-effort|off|false|sym => encode [] filters=aformat=channel_layouts=mono
best-effort|off|false|asym => encode [] filters=aformat=channel_layouts=mono
best-effort|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=0dB,alimiter=limit=0.794328:level=disabled
best-effort|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=0dB,alimiter=limit=0.794328:level=disabled
best-effort|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
best-effort|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
best-effort|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=0dB,alimiter=limit=0.794328:level=disabled,adelay=400,apad=pad_dur=0.4
best-effort|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=0dB,alimiter=limit=0.794328:level=disabled,apad=pad_dur=1.2
best-effort|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
best-effort|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
best-effort|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=0dB,alimiter=limit=0.794328:level=disabled,adelay=400,apad=pad_dur=0.4
best-effort|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.397959,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=0dB,alimiter=limit=0.794328:level=disabled,apad=pad_dur=1.2
lufs-m20.0|off|false|sym => encode [] filters=aformat=channel_layouts=mono
lufs-m20.0|off|false|asym => encode [] filters=aformat=channel_layouts=mono
lufs-m20.0|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=6dB
lufs-m20.0|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=6dB
lufs-m20.0|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m20.0|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m20.0|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=6dB,adelay=400,apad=pad_dur=0.4
lufs-m20.0|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=6dB,apad=pad_dur=1.2
lufs-m20.0|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m20.0|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m20.0|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=6dB,adelay=400,apad=pad_dur=0.4
lufs-m20.0|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=6dB,apad=pad_dur=1.2
lufs-m10.5|off|false|sym => encode [] filters=aformat=channel_layouts=mono
lufs-m10.5|off|false|asym => encode [] filters=aformat=channel_layouts=mono
lufs-m10.5|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-3.5dB
lufs-m10.5|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-3.5dB
lufs-m10.5|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m10.5|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m10.5|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-3.5dB,adelay=400,apad=pad_dur=0.4
lufs-m10.5|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-3.5dB,apad=pad_dur=1.2
lufs-m10.5|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m10.5|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m10.5|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-3.5dB,adelay=400,apad=pad_dur=0.4
lufs-m10.5|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-3.5dB,apad=pad_dur=1.2
flac-stereo-44k|off|false|sym => encode [] filters=aformat=channel_layouts=mono
flac-stereo-44k|off|false|asym => encode [] filters=aformat=channel_layouts=mono
flac-stereo-44k|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=4.1dB
flac-stereo-44k|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=4.1dB
flac-stereo-44k|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
flac-stereo-44k|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
flac-stereo-44k|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=4.1dB,adelay=400,apad=pad_dur=0.4
flac-stereo-44k|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=4.1dB,apad=pad_dur=1.2
flac-stereo-44k|norm|false|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
flac-stereo-44k|norm|false|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
flac-stereo-44k|norm|true|sym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=4.1dB,adelay=400,apad=pad_dur=0.4
flac-stereo-44k|norm|true|asym => encode [] filters=atrim=start=0.374739,asetpts=PTS-STARTPTS,areverse,atrim=start=0.37474,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=4.1dB,apad=pad_dur=1.2
window-single|off|false|sym => encode [] filters=aformat=channel_layouts=mono
window-single|off|false|asym => encode [] filters=aformat=channel_layouts=mono
window-single|off|true|sym => encode [] filters=aformat=channel_layouts=mono
window-single|off|true|asym => encode [] filters=aformat=channel_layouts=mono
window-single|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-single|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
window-single|add|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-single|add|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
window-single|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-single|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
window-single|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
window-single|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-stereo-48k|off|false|sym => encode [] filters=aformat=channel_layouts=mono
wav-stereo-48k|off|false|asym => encode [] filters=aformat=channel_layouts=mono
wav-stereo-48k|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB
wav-stereo-48k|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB
wav-stereo-48k|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-stereo-48k|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-stereo-48k|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB,adelay=400,apad=pad_dur=0.4
wav-stereo-48k|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=3.8dB,apad=pad_dur=1.2
wav-stereo-48k|norm|false|sym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
wav-stereo-48k|norm|false|asym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
wav-stereo-48k|norm|true|sym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=3.8dB,adelay=400,apad=pad_dur=0.4
wav-stereo-48k|norm|true|asym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=3.8dB,apad=pad_dur=1.2
opus-48k|off|false|sym => encode [] filters=aformat=channel_layouts=mono
opus-48k|off|false|asym => encode [] filters=aformat=channel_layouts=mono
opus-48k|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=2dB
opus-48k|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=2dB
opus-48k|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
opus-48k|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
opus-48k|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=2dB,adelay=400,apad=pad_dur=0.4
opus-48k|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=2dB,apad=pad_dur=1.2
opus-48k|norm|false|sym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
opus-48k|norm|false|asym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,apad=pad_dur=1.2
opus-48k|norm|true|sym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=2dB,adelay=400,apad=pad_dur=0.4
opus-48k|norm|true|asym => encode [] filters=atrim=start=0.364,asetpts=PTS-STARTPTS,areverse,atrim=start=0.385334,asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS,aformat=channel_layouts=mono,volume=2dB,apad=pad_dur=1.2
lufs-m20.5|off|false|sym => encode [] filters=aformat=channel_layouts=mono
lufs-m20.5|off|false|asym => encode [] filters=aformat=channel_layouts=mono
lufs-m20.5|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=6.5dB
lufs-m20.5|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=6.5dB
lufs-m20.5|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m20.5|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m20.5|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=6.5dB,adelay=400,apad=pad_dur=0.4
lufs-m20.5|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=6.5dB,apad=pad_dur=1.2
lufs-m20.5|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m20.5|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m20.5|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=6.5dB,adelay=400,apad=pad_dur=0.4
lufs-m20.5|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=6.5dB,apad=pad_dur=1.2
lufs-m19.5|off|false|sym => encode [] filters=aformat=channel_layouts=mono
lufs-m19.5|off|false|asym => encode [] filters=aformat=channel_layouts=mono
lufs-m19.5|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=5.5dB
lufs-m19.5|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=5.5dB
lufs-m19.5|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m19.5|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m19.5|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=5.5dB,adelay=400,apad=pad_dur=0.4
lufs-m19.5|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=5.5dB,apad=pad_dur=1.2
lufs-m19.5|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m19.5|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m19.5|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=5.5dB,adelay=400,apad=pad_dur=0.4
lufs-m19.5|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=5.5dB,apad=pad_dur=1.2
lufs-m10.0|off|false|sym => encode [] filters=aformat=channel_layouts=mono
lufs-m10.0|off|false|asym => encode [] filters=aformat=channel_layouts=mono
lufs-m10.0|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-4dB
lufs-m10.0|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-4dB
lufs-m10.0|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m10.0|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m10.0|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-4dB,adelay=400,apad=pad_dur=0.4
lufs-m10.0|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-4dB,apad=pad_dur=1.2
lufs-m10.0|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m10.0|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m10.0|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-4dB,adelay=400,apad=pad_dur=0.4
lufs-m10.0|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-4dB,apad=pad_dur=1.2
lufs-m9.5|off|false|sym => encode [] filters=aformat=channel_layouts=mono
lufs-m9.5|off|false|asym => encode [] filters=aformat=channel_layouts=mono
lufs-m9.5|off|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-4.5dB
lufs-m9.5|off|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-4.5dB
lufs-m9.5|add|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m9.5|add|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m9.5|add|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-4.5dB,adelay=400,apad=pad_dur=0.4
lufs-m9.5|add|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-4.5dB,apad=pad_dur=1.2
lufs-m9.5|norm|false|sym => encode [] filters=aformat=channel_layouts=mono,adelay=400,apad=pad_dur=0.4
lufs-m9.5|norm|false|asym => encode [] filters=aformat=channel_layouts=mono,apad=pad_dur=1.2
lufs-m9.5|norm|true|sym => encode [] filters=aformat=channel_layouts=mono,volume=-4.5dB,adelay=400,apad=pad_dur=0.4
lufs-m9.5|norm|true|asym => encode [] filters=aformat=channel_layouts=mono,volume=-4.5dB,apad=pad_dur=1.2
"#;
