//! Témoins de l’ancien détecteur, mesurés par la passe A unique.
use crate::support::audio_norm::mono_compat::{
    MonoAssessment, MonoVerdict, MONO_CANCELLATION_DELTA_DB, MONO_VANISH_DELTA_DB,
};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
fn ffmpeg() -> Option<PathBuf> {
    Some(crate::support::ffmpeg::get_ffmpeg_path().expect("ffmpeg requis"))
}
struct Dir(PathBuf);

impl Dir {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "story_studio_mono_compat_{name}_{}_{}",
            std::process::id(),
            crate::support::ffmpeg::now_millis()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Fabrique un témoin : `inputs` sont des sources lavfi, `graph` le filtre complexe (sortie `[out]`),
/// `codec` les arguments d'encodage.
fn witness(
    ffmpeg: &Path,
    dir: &Dir,
    name: &str,
    inputs: &[&str],
    graph: &str,
    codec: &[&str],
) -> PathBuf {
    let extension = if codec.contains(&"aac") {
        "m4a"
    } else if codec.contains(&"libmp3lame") {
        "mp3"
    } else {
        "wav"
    };
    let path = dir.0.join(format!("{name}.{extension}"));
    let mut command = Command::new(ffmpeg);
    command.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y"]);
    for input in inputs {
        command.args(["-f", "lavfi", "-i", input]);
    }
    command.args(["-filter_complex", graph, "-map", "[out]"]);
    command.args(codec);
    command.arg(&path);
    crate::support::ffmpeg::apply_no_window(&mut command);
    let output = command.output().unwrap();
    assert!(
        output.status.success(),
        "{name}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    path
}

fn pink(seed: u32, seconds: f64) -> String {
    format!("anoisesrc=c=pink:seed={seed}:amplitude=0.2:duration={seconds}:sample_rate=44100")
}

const WAV: &[&str] = &["-c:a", "pcm_f32le"];

fn assess(ffmpeg: &Path, path: &Path) -> MonoAssessment {
    use crate::support::audio_norm::analysis::*;
    use sha2::{Digest, Sha256};
    let ctx = AnalysisContext::new(ffmpeg.to_path_buf());
    let req = AnalysisRequest {
        source: path,
        content_sha256: Sha256::digest(std::fs::read(path).unwrap_or_default()).into(),
        stream_rank: None,
        measures: MeasureSet::BASE,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::Shared,
        deadline: Instant::now() + Duration::from_secs(120),
    };
    analyze(&ctx, &req, &|| false).map_or(MonoAssessment::UNKNOWN, |a| a.mono_assessment())
}

#[test]
fn witnesses_from_the_plan_get_the_expected_verdicts() {
    let Some(ffmpeg) = ffmpeg() else { return };
    let dir = Dir::new("witnesses");
    let noise = pink(1, 10.0);
    let mut failures = Vec::new();
    let mut check = |name: &str, path: PathBuf, expected: MonoVerdict| {
        let assessment = assess(&ffmpeg, &path);
        eprintln!("{name}: {:?} {:?}", assessment.verdict, assessment.metrics);
        if assessment.verdict != expected {
            failures.push(format!(
                "{name}: obtenu {:?}, attendu {expected:?}",
                assessment.verdict
            ));
        }
    };
    let stereo = |gain: &str| format!("[0]pan=stereo|c0=c0|c1={gain}*c0[out]");

    check(
        "centre",
        witness(&ffmpeg, &dir, "centre", &[&noise], &stereo("1"), WAV),
        MonoVerdict::Unaffected,
    );
    let (a, b) = (pink(1, 10.0), pink(2, 10.0));
    check(
        "decorrele",
        witness(
            &ffmpeg,
            &dir,
            "decorrele",
            &[&a, &b],
            "[0][1]amerge=inputs=2[out]",
            WAV,
        ),
        MonoVerdict::Unaffected,
    );
    check(
        "canal muet",
        witness(&ffmpeg, &dir, "muet", &[&noise], &stereo("0"), WAV),
        MonoVerdict::Unaffected,
    );
    check(
        "D = -0,5 G",
        witness(&ffmpeg, &dir, "demi", &[&noise], &stereo("-0.5"), WAV),
        MonoVerdict::Cancellation,
    );
    check(
        "D = -0,9 G",
        witness(&ffmpeg, &dir, "neuf", &[&noise], &stereo("-0.9"), WAV),
        MonoVerdict::Fold,
    );
    check(
        "D = -G",
        witness(&ffmpeg, &dir, "oppose", &[&noise], &stereo("-1"), WAV),
        MonoVerdict::Fold,
    );
    check(
        "stéréo muette",
        witness(
            &ffmpeg,
            &dir,
            "silence",
            &[&noise],
            "[0]volume=0,pan=stereo|c0=c0|c1=c0[out]",
            WAV,
        ),
        MonoVerdict::Unaffected,
    );

    // Opposition partielle : 4 s centrées puis 6 s opposées.
    let partial = "[0]asplit=2[a][b];[a]atrim=0:4,asetpts=PTS-STARTPTS,pan=stereo|c0=c0|c1=c0[x];\
                   [b]atrim=4:10,asetpts=PTS-STARTPTS,pan=stereo|c0=c0|c1=-1*c0[y];[x][y]concat=n=2:v=0:a=1[out]";
    check(
        "opposition partielle",
        witness(&ffmpeg, &dir, "partielle", &[&noise], partial, WAV),
        MonoVerdict::Dropouts,
    );
    // Une seconde centrée au milieu de vingt secondes opposées.
    let long = pink(1, 20.0);
    let voice = "[0]asplit=3[a][b][c];[a]atrim=0:9,asetpts=PTS-STARTPTS,pan=stereo|c0=c0|c1=-1*c0[x];\
                 [b]atrim=9:10,asetpts=PTS-STARTPTS,pan=stereo|c0=c0|c1=c0[y];\
                 [c]atrim=10:20,asetpts=PTS-STARTPTS,pan=stereo|c0=c0|c1=-1*c0[z];[x][y][z]concat=n=3:v=0:a=1[out]";
    check(
        "voix centrée au milieu",
        witness(&ffmpeg, &dir, "voix", &[&long], voice, WAV),
        MonoVerdict::Dropouts,
    );

    // Sons plus courts qu'une fenêtre.
    let short = pink(1, 0.3);
    check(
        "0,3 s opposé",
        witness(&ffmpeg, &dir, "court-oppose", &[&short], &stereo("-1"), WAV),
        MonoVerdict::Fold,
    );
    check(
        "0,3 s canal muet",
        witness(&ffmpeg, &dir, "court-muet", &[&short], &stereo("0"), WAV),
        MonoVerdict::Unaffected,
    );
    check(
        "0,3 s centré",
        witness(&ffmpeg, &dir, "court-centre", &[&short], &stereo("1"), WAV),
        MonoVerdict::Unaffected,
    );

    // Le MP3 stéréo presque inversé (le format des packs), joint ou non.
    check(
        "MP3 D = -0,99 G",
        witness(
            &ffmpeg,
            &dir,
            "mp3",
            &[&noise],
            &stereo("-0.99"),
            &["-c:a", "libmp3lame", "-b:a", "128k"],
        ),
        MonoVerdict::Fold,
    );

    // 5.1 : FL = −FR, le reste muet (pas de repli) ; la voix au centre seule ne se perd pas.
    let surround = "[0]pan=5.1|FL=c0|FR=-1*c0|FC=0*c0|LFE=0*c0|BL=0*c0|BR=0*c0[out]";
    check(
        "5.1 FL = -FR",
        witness(&ffmpeg, &dir, "cinq-un", &[&noise], surround, WAV),
        MonoVerdict::Vanishes,
    );
    let centre = "[0]pan=5.1|FL=0*c0|FR=0*c0|FC=c0|LFE=0*c0|BL=0*c0|BR=0*c0[out]";
    check(
        "5.1 voix au centre",
        witness(&ffmpeg, &dir, "cinq-un-centre", &[&noise], centre, WAV),
        MonoVerdict::Unaffected,
    );

    // Contre-exemple de la relecture : 440 Hz centré à 0,02 sous 1 kHz opposé à 0,3, 0,3 s et 5 s.
    for seconds in [0.3, 5.0] {
        let input = format!(
            "aevalsrc=0.02*sin(2*PI*440*t)+0.3*sin(2*PI*1000*t)|0.02*sin(2*PI*440*t)-0.3*sin(2*PI*1000*t):s=44100:d={seconds}"
        );
        check(
            &format!("contre-exemple {seconds} s"),
            witness(
                &ffmpeg,
                &dir,
                &format!("ref-{seconds}"),
                &[&input],
                "[0]anull[out]",
                WAV,
            ),
            MonoVerdict::Vanishes,
        );
    }
    // Voix centrée à −40 dB sous un bruit rose opposé : jamais de repli.
    let (noise_30, voice_tone) = (
        pink(7, 5.0),
        "sine=frequency=300:sample_rate=44100:duration=5".to_string(),
    );
    check(
        "voix centrée -40 dB sous bruit opposé",
        witness(
            &ffmpeg,
            &dir,
            "voix-40",
            &[&noise_30, &voice_tone],
            "[1]volume=0.007[v];[0][v]amerge=inputs=2,pan=stereo|c0=c0+c1|c1=c1-c0[out]",
            WAV,
        ),
        MonoVerdict::Vanishes,
    );
    // Dither indépendant à −46 dBFS, en entiers 16 bits : le repli reste permis.
    let quiet = "aevalsrc=0.005*sin(2*PI*300*t)|-0.005*sin(2*PI*300*t):s=44100:d=5";
    check(
        "voix -46 dBFS en s16 avec dither",
        witness(
            &ffmpeg,
            &dir,
            "dither",
            &[quiet],
            "[0]aresample=dither_method=triangular[out]",
            &["-c:a", "pcm_s16le"],
        ),
        MonoVerdict::Fold,
    );
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn opposed_pink_noise_through_aac_is_never_folded() {
    let Some(ffmpeg) = ffmpeg() else { return };
    let dir = Dir::new("aac");
    let noise = pink(3, 10.0);
    let path = witness(
        &ffmpeg,
        &dir,
        "aac",
        &[&noise],
        "[0]pan=stereo|c0=c0|c1=-1*c0[out]",
        &["-c:a", "aac", "-b:a", "128k"],
    );
    let assessment = assess(&ffmpeg, &path);
    eprintln!(
        "AAC bruit rose D = -G : {:?} {:?}",
        assessment.verdict, assessment.metrics
    );
    assert_ne!(assessment.verdict, MonoVerdict::Fold);
    assert!(assessment.metrics.unwrap().delta_g_db >= MONO_CANCELLATION_DELTA_DB);
}

fn audio_files(root: &Path, found: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            audio_files(&path, found);
        } else if crate::support::media_formats::is_audio_path(&path) {
            found.push(path);
        }
    }
    found.sort();
}

fn percentiles(values: &mut [f64]) -> String {
    if values.is_empty() {
        return "aucune valeur".to_string();
    }
    values.sort_by(f64::total_cmp);
    let at = |share: f64| values[((values.len() - 1) as f64 * share).round() as usize];
    format!(
        "n={} min={:.2} p10={:.2} médiane={:.2} p90={:.2} p99={:.2} max={:.2}",
        values.len(),
        at(0.0),
        at(0.1),
        at(0.5),
        at(0.9),
        at(0.99),
        at(1.0)
    )
}

/// Même comparaison pour le corpus privé et les témoins courts de la CI.
fn assess_with_parity(ffmpeg: &Path, path: &Path, failures: &mut Vec<String>) -> MonoAssessment {
    use crate::support::audio_norm::analysis::*;
    let with = AnalysisContext::new(ffmpeg.to_path_buf());
    let mut without = AnalysisContext::new(ffmpeg.to_path_buf());
    without.mono_enabled = false;
    let request = super::request(path, MeasureSet::WITH_ENVELOPE);
    let after = analyze(&with, &request, &|| false);
    let before = analyze(&without, &request, &|| false);
    let (Ok(after), Ok(before)) = (&after, &before) else {
        failures.push(format!(
            "{} : analyse avec={after:?}, sans={before:?}",
            path.display()
        ));
        return MonoAssessment::UNKNOWN;
    };
    let mut differences = Vec::new();
    if std::mem::discriminant(&before.decodability) != std::mem::discriminant(&after.decodability) {
        differences.push("issue");
    }
    if before.stream != after.stream
        || before
            .stream
            .as_ref()
            .and_then(|s| s.duration_secs)
            .map(f64::to_bits)
            != after
                .stream
                .as_ref()
                .and_then(|s| s.duration_secs)
                .map(f64::to_bits)
    {
        differences.push("flux");
    }
    let clip_bits = |analysis: &SoundAnalysis| {
        analysis
            .clip
            .map(|c| (c.peak_db.to_bits(), c.peak_count, c.samples))
    };
    if clip_bits(before) != clip_bits(after) {
        differences.push("écrêtage");
    }
    let envelope_bits = |analysis: &SoundAnalysis| {
        analysis.envelope.as_ref().map(|e| {
            e.pairs()
                .into_iter()
                .map(|(t, rms)| (t.to_bits(), rms.to_bits()))
                .collect::<Vec<_>>()
        })
    };
    if envelope_bits(before) != envelope_bits(after) {
        differences.push("enveloppe");
    }
    if with.launch_count() != without.launch_count() {
        differences.push("lancements");
    }
    if !differences.is_empty() {
        failures.push(format!(
            "{} : {} (avec={:?}, sans={:?})",
            path.display(),
            differences.join(", "),
            after.decodability,
            before.decodability
        ));
    }
    after.mono_assessment()
}

#[test]
fn gate_a_parity_on_three_synthetic_witnesses() {
    let ffmpeg = ffmpeg().unwrap();
    let mut failures = Vec::new();
    for id in ["wav-stereo-44k", "wav-mono-44k", "mp3-damaged-middle"] {
        assess_with_parity(&ffmpeg, &super::witness(id), &mut failures);
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Porte A : passe le détecteur sur une médiathèque réelle (`SS_MONO_ASSETS_DIR`, dossier lu
/// récursivement). Attendu : aucun avis mono. Imprime aussi les distributions de Δ_G, de Δ_w maximal et du
/// résidu central maximal des sons non mono, et le décompte « Δ_G entre 3 et 20 avec |ρ(M,S)| < 0,2 »
/// (contenu central indépendant de la différence : le cas d'une opposition à large bande codée avec perte).
/// Ne change rien et n'écrit rien.
#[test]
#[ignore = "requires SS_MONO_ASSETS_DIR"]
fn mono_gate_a_from_env() {
    let root = std::env::var("SS_MONO_ASSETS_DIR").expect("SS_MONO_ASSETS_DIR");
    let ffmpeg = crate::support::ffmpeg::get_ffmpeg_path().expect("FFmpeg");
    let mut files = Vec::new();
    audio_files(Path::new(&root), &mut files);
    let mut parity_failures = Vec::new();
    let (mut delta_g, mut delta_w, mut residual) = (Vec::new(), Vec::new(), Vec::new());
    let (mut notices, mut unknown, mut mono, mut between) = (Vec::new(), 0, 0, Vec::new());
    for path in &files {
        let assessment = assess_with_parity(&ffmpeg, path, &mut parity_failures);
        let Some(metrics) = assessment.metrics else {
            if assessment.verdict == MonoVerdict::Unknown {
                unknown += 1;
                eprintln!("INCONNU {}", path.display());
            } else {
                mono += 1;
            }
            continue;
        };
        delta_g.push(metrics.delta_g_db.min(99.0));
        delta_w.push(metrics.delta_w_max_db.min(99.0));
        residual.push(metrics.residual_max_db.clamp(-99.0, 99.0));
        if assessment.verdict.notice_code().is_some() {
            notices.push(format!(
                "{:?} {} {metrics:?}",
                assessment.verdict,
                path.display()
            ));
        }
        if (MONO_CANCELLATION_DELTA_DB..MONO_VANISH_DELTA_DB).contains(&metrics.delta_g_db)
            && metrics.ms_correlation.abs() < 0.2
        {
            between.push(format!(
                "{} Δ_G={:.1} ρ={:.2}",
                path.display(),
                metrics.delta_g_db,
                metrics.ms_correlation
            ));
        }
    }
    // Le cas 7a complète la preuve de parité sans changer l'effectif du corpus.
    if let Some(path) = std::env::var_os("SOUND_ORACLE_CASE_7A") {
        let path = PathBuf::from(path);
        assert!(path.is_file(), "SOUND_ORACLE_CASE_7A : fichier absent");
        if !files.contains(&path) {
            assess_with_parity(&ffmpeg, &path, &mut parity_failures);
        }
    }
    eprintln!(
        "PORTE A : {} fichiers audio, {mono} mono ou muets, {unknown} inconnus",
        files.len()
    );
    eprintln!("PORTE A : Δ_G {}", percentiles(&mut delta_g));
    eprintln!("PORTE A : Δ_w max {}", percentiles(&mut delta_w));
    eprintln!(
        "PORTE A : résidu central max (dB sous S) {}",
        percentiles(&mut residual)
    );
    eprintln!(
        "PORTE A : Δ_G entre 3 et 20 avec |ρ(M,S)| < 0,2 : {}",
        between.len()
    );
    for line in &between {
        eprintln!("PORTE A :   {line}");
    }
    eprintln!("PORTE A : avis mono : {}", notices.len());
    for line in &notices {
        eprintln!("PORTE A :   {line}");
    }
    for failure in &parity_failures {
        eprintln!("PORTE A : ÉCART {failure}");
    }
    assert!(
        parity_failures.is_empty(),
        "écarts de parité :\n{}",
        parity_failures.join("\n")
    );
    assert!(notices.is_empty(), "la porte A attend aucun avis mono");
    assert_eq!(unknown, 0, "un Unknown ne valide pas la porte A");
    if let Ok(expected) = std::env::var("SS_MONO_EXPECTED_STEREOS") {
        assert_eq!(
            delta_g.len(),
            expected.parse::<usize>().unwrap(),
            "effectif stéréo attendu"
        );
    }
}
