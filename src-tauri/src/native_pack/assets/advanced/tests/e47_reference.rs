use super::*;
use crate::domain::project::SilenceMode;
use crate::native_pack::advanced_export::export_advanced_pack_with_cancel;
use crate::support::audio_norm::analysis::AnalysisContext;
use sha2::{Digest, Sha256};

// Empreintes capturées sur git archive 05b43bc8, jamais sur le moteur testé.
// Le graphe conserve une porte externe : ses UUID proviennent des documents sauvegardés.
#[test]
fn e47_reference_non_fold_packs() {
    let scratch = Scratch::new("e47-reference");
    check_reference(&scratch.root, false);
}

#[test]
#[ignore = "ZIP graphe : documents graphe avec UUID d'origine requis via E47_REFERENCE_ROOT"]
fn e47_reference_non_fold_graphs() {
    let root = PathBuf::from(std::env::var("E47_REFERENCE_ROOT").expect("documents graphe requis"));
    check_reference(&root, true);
}

fn check_reference(root: &Path, graphs: bool) {
    let ffmpeg = get_ffmpeg_path().unwrap();
    let sha = format!("{:x}", Sha256::digest(fs::read(&ffmpeg).unwrap()));
    let references: std::collections::BTreeMap<String, Reference> =
        serde_json::from_str(include_str!("e47_reference.json")).unwrap();
    let expected = references.get(&sha).unwrap_or_else(|| panic!(
        "ffmpeg SHA-256 {sha} sans reference. Capturer dans git archive 05b43bc8 avec write_e47_reference_dump : voir bench/sound-oracle/capture-e47.mjs et LISEZMOI.md ; jamais avec le moteur teste."
    ));
    let expected: Reference = expected
        .iter()
        .filter(|(id, _)| id.ends_with("-graph") == graphs)
        .map(|(id, hashes)| (id.clone(), hashes.clone()))
        .collect();
    assert_eq!(collect_reference(root, graphs, &ffmpeg), expected);
}

type Reference = std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>;

fn collect_reference(root: &Path, graphs: bool, ffmpeg: &Path) -> Reference {
    let mut captured = Reference::new();
    let cover = root.join("cover.png");
    fs::write(&cover, png_bytes(320, 240, 11)).unwrap();
    let cases = [
        ("mono", "aevalsrc=0.1*sin(2*PI*440*t):s=44100:d=1", false),
        ("stereo", "aevalsrc=0.1*sin(2*PI*440*t)|0.08*sin(2*PI*670*t):s=48000:d=1", false),
        ("ref-short", "aevalsrc=0.02*sin(2*PI*440*t)+0.3*sin(2*PI*1000*t)|0.02*sin(2*PI*440*t)-0.3*sin(2*PI*1000*t):s=44100:d=0.3", false),
        ("ref-long", "aevalsrc=0.02*sin(2*PI*440*t)+0.3*sin(2*PI*1000*t)|0.02*sin(2*PI*440*t)-0.3*sin(2*PI*1000*t):s=44100:d=5", false),
        ("pink-aac", "anoisesrc=c=pink:seed=7:amplitude=0.2:duration=5:sample_rate=44100,pan=stereo|c0=c0|c1=-1*c0", true),
    ];
    for (name, input, aac) in cases {
        let source = root.join(format!("{name}.{}", if aac { "m4a" } else { "wav" }));
        if !graphs {
            super::pack_audio::ffmpeg_output(
                ffmpeg,
                &[
                    "-f",
                    "lavfi",
                    "-i",
                    input,
                    "-c:a",
                    if aac { "aac" } else { "pcm_f32le" },
                    "-b:a",
                    "128k",
                    source.to_str().unwrap(),
                ],
            );
        }
        for (mode, mode_name) in [
            (SilenceMode::Off, "off"),
            (SilenceMode::Add, "add"),
            (SilenceMode::Normalize, "normalize"),
        ] {
            for harmonize in [false, true] {
                for kind in if graphs {
                    &["graph"][..]
                } else {
                    &["pack", "simple"][..]
                } {
                    let kind = *kind;
                    let id = format!("{name}-{mode_name}-{harmonize}-{kind}");
                    let out = root.join(format!("after-{id}"));
                    fs::create_dir_all(&out).unwrap();
                    let ctx = AnalysisContext::new(ffmpeg.to_path_buf());
                    let mut project =
                        super::menus_pack::kind_project("pack", &source, &source, &cover);
                    project.global_options.silence_mode = Some(mode);
                    project.global_options.harmonize_loudness = harmonize;
                    let zip_path = if kind == "graph" {
                        let saved = root.join(format!("{id}-graph.json"));

                        let graph: serde_json::Value =
                            serde_json::from_slice(&fs::read(saved).unwrap()).unwrap();
                        let bindings: Vec<AdvancedMediaBinding> =
                            serde_json::from_value(graph["mediaBindings"].clone()).unwrap();
                        export_advanced_pack_with_cancel(
                            graph["payload"].as_str().unwrap(),
                            &bindings,
                            &out,
                            &AdvancedAudioOptions {
                                silence_mode: mode,
                                harmonize_loudness: harmonize,
                                ..Default::default()
                            },
                            None,
                            None,
                            None,
                            None,
                            &|_| {},
                            &|| false,
                            &ctx,
                        )
                        .unwrap()
                        .zip_path
                    } else {
                        project.project_type = Some(kind.to_string());
                        crate::native_pack::generate_native_pack_v1_with_analysis(
                            &project,
                            out.to_str().unwrap(),
                            &|_| {},
                            &|| false,
                            &ctx,
                        )
                        .unwrap()
                        .zip_path
                    };
                    let mut hashes = std::collections::BTreeMap::new();
                    hashes.insert(
                        "ffmpeg-launches".to_string(),
                        ctx.launch_count().to_string(),
                    );
                    if kind == "graph" {
                        hashes.insert(
                            "zip".to_string(),
                            format!("{:x}", Sha256::digest(fs::read(&zip_path).unwrap())),
                        );
                    } else {
                        use std::io::Read;
                        let mut zip =
                            zip::ZipArchive::new(fs::File::open(&zip_path).unwrap()).unwrap();
                        for n in 0..zip.len() {
                            let mut f = zip.by_index(n).unwrap();
                            if f.name().starts_with("assets/") || f.name() == "thumbnail.png" {
                                let mut b = Vec::new();
                                f.read_to_end(&mut b).unwrap();
                                hashes.insert(
                                    f.name().to_string(),
                                    format!("{:x}", Sha256::digest(b)),
                                );
                            }
                        }
                    }
                    captured.insert(id, hashes);
                }
            }
        }
    }
    captured
}
