use crate::support::user_message::{codes, MessageLabel, UserMessage};
use sha1::{Digest, Sha1};
use std::fs;
use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;
#[cfg(test)]
use std::process::{Command, Stdio};

#[cfg(test)]
use super::super::sanitize_stage_label;
#[cfg(test)]
use super::super::CanonicalOptions;
use super::super::NativeGenerationWarning;
use crate::domain::project::SilenceMode;
use crate::support::audio_norm::analysis::{
    analyze, loudness, AnalysisContext, AnalysisRequest, DownmixLaw, LoudnessMode, LoudnessOutcome,
    MeasureSet, Sharing,
};
use crate::support::audio_norm::{
    build_edge_silence_filters_with_targets, build_loudness_filters, EdgeMeasure,
    EdgeSilenceFilters, HarmonizationNotice, LoudnessAction, DEVICE_DOWNMIX_FILTER,
    DEVICE_ENCODE_SWR_ARGS, EDGE_SILENCE_SEC, NOTICE_NEAR_MUTE_BOOST,
};
#[cfg(test)]
use crate::support::audio_norm::{harmonization_notice, plan_loudness_fix};
use crate::support::ffmpeg::audio_stream_specifier;
#[cfg(test)]
use crate::support::ffmpeg::now_millis;

#[cfg(test)]
use super::advanced::format::parse_mpeg_frame_header;
use super::advanced::probe::DEFAULT_TOOL_DEADLINE;
use super::sound_facts::pass_deadline;

/// Tolérance sur les silences de bord pour la copie verbatim : un MP3 dont les
/// bords sont déjà ≈ `EDGE_SILENCE_SEC` n'a pas besoin d'être re-traité en mode
/// `Normalize`.
const VERBATIM_EDGE_TOLERANCE_SEC: f64 = 0.05;

#[cfg(test)]
thread_local! {
    static ENCODE_FILTERS_SEEN: std::cell::RefCell<Option<String>> =
        const { std::cell::RefCell::new(None) };
}

/// Chaîne de filtres de l'encodage du dernier son préparé sur ce fil (tests de loi).
#[cfg(test)]
pub(crate) fn encode_filters_seen() -> Option<String> {
    ENCODE_FILTERS_SEEN.with(|seen| seen.borrow().clone())
}

/// Adaptateur à un son du **nouveau** chemin des menus (analyse, plan, exécuteur), avec
/// un contexte et un espace de travail neufs : réservé aux tests. Il ne prétend pas
/// être l'ancien chemin ; la sortie est recopiée dans `processed_audio_dir` pour que
/// l'appelant la relise après effacement de l'espace.
#[cfg(test)]
pub(crate) fn menus_single_sound_for_tests(
    source_path: &str,
    ffmpeg: &Path,
    processed_audio_dir: &Path,
    options: &CanonicalOptions,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
    context: (&str, MessageLabel),
) -> Result<AudioPreparationResult, String> {
    use super::advanced::executor::TaskExecutor;
    use super::advanced::probe::DEFAULT_TOOL_DEADLINE;
    use super::advanced::workspace::AdvancedWorkspace;
    use super::menu_sounds::{finish, prepare, MenuSounds, SoundRequest};
    let (role, label) = context;
    let analysis = AnalysisContext::new(ffmpeg.to_path_buf());
    let root =
        std::env::temp_dir().join(format!("story_studio_menu_sound_{}", uuid::Uuid::new_v4()));
    // Le dossier de travail s'efface sur toutes les issues, refus compris.
    struct RemoveOnDrop(PathBuf);
    impl Drop for RemoveOnDrop {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = RemoveOnDrop(root.clone());
    let workspace = AdvancedWorkspace::open(&root).map_err(|error| error.message)?;
    let executor = TaskExecutor::new(&workspace, ffmpeg, DEFAULT_TOOL_DEADLINE);
    let tools = MenuSounds::new(&analysis, &workspace, &executor);
    let cancel = || false;
    ENCODE_FILTERS_SEEN.with(|seen| *seen.borrow_mut() = None);
    let prepared = prepare(
        &tools,
        &SoundRequest {
            source_path,
            role,
            label: &label,
            options,
            leading_silence_sec,
            trailing_silence_sec,
        },
        &cancel,
    )?;
    ENCODE_FILTERS_SEEN.with(|seen| *seen.borrow_mut() = prepared.filters.clone());
    let (produced, warnings) = finish(&tools, &prepared, role, &label, &cancel)?;
    let output = processed_audio_dir.join(processed_audio_output_name(role));
    fs::copy(&produced, &output).map_err(|error| error.to_string())?;
    Ok(AudioPreparationResult {
        preparation: if prepared.verbatim {
            AudioPreparation::Verbatim { source: output }
        } else {
            AudioPreparation::Encoded { output }
        },
        warnings,
    })
}

/// Résultat de la préparation d'un asset audio pour le pack natif.
#[cfg(test)]
pub(crate) enum AudioPreparation {
    /// Asset déjà parfait (MP3 natif mono 44.1, niveau en bande morte, silences
    /// conformes) : copié verbatim, sans ré-encodage lossy.
    Verbatim { source: PathBuf },
    /// Asset ré-encodé en MP3 dans `processed_audio_dir`.
    Encoded { output: PathBuf },
}

#[cfg(test)]
pub(crate) struct AudioPreparationResult {
    pub(crate) preparation: AudioPreparation,
    pub(crate) warnings: Vec<NativeGenerationWarning>,
}

#[cfg(test)]
pub(crate) fn mp3_header_is_native_compatible(bytes: &[u8]) -> bool {
    parse_mpeg_frame_header(bytes).is_some_and(|header| header.is_studio_conform())
}

pub(crate) fn find_mpeg_sync(bytes: &[u8]) -> Option<usize> {
    let start = id3v2_end(bytes)?;

    let search = bytes.get(start..)?;
    for i in 0..search.len().saturating_sub(1) {
        if search[i] == 0xFF && (search[i + 1] & 0xE0) == 0xE0 {
            return Some(start + i);
        }
    }
    None
}

/// Taille syncsafe du tag de tête, pied ID3v2.4 compris.
pub(crate) fn id3v2_end(bytes: &[u8]) -> Option<usize> {
    if !bytes.starts_with(b"ID3") {
        return Some(0);
    }
    let header = bytes.get(..10)?;
    if header[6..10].iter().any(|byte| byte & 0x80 != 0) {
        return None;
    }
    let size = header[6..10]
        .iter()
        .fold(0_usize, |size, byte| (size << 7) | usize::from(*byte));
    let footer = if header[3] == 4 && header[5] & 0x10 != 0 {
        10
    } else {
        0
    };
    Some(10 + size + footer)
}

/// Débits MPEG-1 couche III (kbit/s), indice 1 à 14 ; 0 (débit libre) et 15 sont refusés.
const MPEG1_LAYER3_KBPS: [u32; 16] = [
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];

/// Taille de l'en-tête et du pied d'un tag APEv2.
const APE_BLOCK_LEN: u64 = 32;

/// Longueur d'une trame MPEG-1 couche III, 44,1 kHz, mono, à débit fixé dans l'en-tête ;
/// `None` pour tout autre en-tête (autre version, couche, fréquence, deux canaux, débit
/// libre ou réservé).
fn studio_frame_len(header: [u8; 4]) -> Option<u64> {
    let kbps = MPEG1_LAYER3_KBPS[usize::from(header[2] >> 4)];
    let conform = header[0] == 0xff
        && header[1] & 0xfe == 0xfa // sync, MPEG-1, couche III (bit de protection libre)
        && kbps != 0
        && (header[2] >> 2) & 3 == 0 // 44,1 kHz
        && header[3] >> 6 == 3; // mono
    conform.then(|| u64::from(144 * kbps * 1000 / 44_100) + u64::from((header[2] >> 1) & 1))
}

/// Les `count` items APEv2 lus depuis `from` remplissent exactement `items_len` octets : valeur
/// (4 octets), drapeaux (4), clé terminée par 0 (2 à 255 caractères ASCII imprimables), valeur.
fn ape_items_fill(
    file: &mut fs::File,
    from: u64,
    items_len: u64,
    count: u32,
) -> std::io::Result<bool> {
    use std::io::{BufReader, Read, Seek, SeekFrom};
    file.seek(SeekFrom::Start(from))?;
    let mut reader = BufReader::new((&mut *file).take(items_len));
    let mut consumed = 0_u64;
    for _ in 0..count {
        let mut head = [0u8; 8];
        if reader.read_exact(&mut head).is_err() {
            return Ok(false);
        }
        let value_len = u64::from(u32::from_le_bytes(head[..4].try_into().unwrap()));
        consumed += 8;
        let mut key_len = 0_u64;
        loop {
            let mut byte = [0u8; 1];
            if reader.read_exact(&mut byte).is_err() {
                return Ok(false);
            }
            consumed += 1;
            if byte[0] == 0 {
                break;
            }
            if !(0x20..=0x7e).contains(&byte[0]) {
                return Ok(false);
            }
            key_len += 1;
            if key_len > 255 {
                return Ok(false);
            }
        }
        if key_len < 2 || consumed + value_len > items_len {
            return Ok(false);
        }
        let skipped = std::io::copy(&mut (&mut reader).take(value_len), &mut std::io::sink())?;
        if skipped != value_len {
            return Ok(false);
        }
        consumed += value_len;
    }
    Ok(count > 0 && consumed == items_len)
}

/// Fin de la zone audio : le tag de fin reconnu en est retiré. ID3v1 (128 octets, à la fin
/// du fichier) puis APEv2 (pied `APETAGEX` de 32 octets, taille cohérente avec son en-tête
/// éventuel). Tout autre reste (Lyrics3v2, ID3v1 étendu `TAG+`, ID3v2 final, APE incohérent)
/// n'est pas reconnu : il reste dans la zone et fait échouer la couverture exacte.
fn audio_end(file: &mut fs::File, start: u64, len: u64) -> std::io::Result<u64> {
    use std::io::{Read, Seek, SeekFrom};
    let mut end = len;
    if end >= start + 128 {
        let mut tag = [0u8; 3];
        file.seek(SeekFrom::Start(end - 128))?;
        file.read_exact(&mut tag)?;
        if &tag == b"TAG" {
            end -= 128;
        }
    }
    if end >= start + APE_BLOCK_LEN {
        let mut footer = [0u8; APE_BLOCK_LEN as usize];
        file.seek(SeekFrom::Start(end - APE_BLOCK_LEN))?;
        file.read_exact(&mut footer)?;
        if footer.starts_with(b"APETAGEX") {
            let word = |at: usize| u32::from_le_bytes(footer[at..at + 4].try_into().unwrap());
            let (size, flags) = (u64::from(word(12)), word(20));
            let has_header = flags & (1 << 31) != 0;
            let is_header = flags & (1 << 29) != 0;
            let total = size + if has_header { APE_BLOCK_LEN } else { 0 };
            if !is_header && size >= APE_BLOCK_LEN && end - start >= total {
                // Sans en-tête, rien ne borne le début du tag : seule sa liste d'items, qui doit
                // remplir exactement la taille déclarée, prouve que ces octets en sont un.
                // Dans le doute, le tag n'est pas reconnu et la copie est refusée.
                let consistent = if has_header {
                    let mut header = [0u8; APE_BLOCK_LEN as usize];
                    file.seek(SeekFrom::Start(end - total))?;
                    file.read_exact(&mut header)?;
                    header.starts_with(b"APETAGEX")
                        && header[12..16] == footer[12..16]
                        && u32::from_le_bytes(header[20..24].try_into().unwrap()) & (1 << 29) != 0
                } else {
                    ape_items_fill(file, end - total, size - APE_BLOCK_LEN, word(16))?
                };
                if consistent {
                    end -= total;
                }
            }
        }
    }
    Ok(end)
}

/// Seule règle de copie à l'identique des sons : l'étendue d'octets d'un MP3 que la Lunii lit
/// tel quel, ou `None` (il faut alors l'encoder). La décision et la copie passent toutes deux
/// ici, elles ne peuvent pas diverger.
///
/// Après un ID3v2 de tête éventuel, **chaque** trame de la zone audio doit être MPEG-1
/// couche III, 44,1 kHz, mono, à débit fixé dans l'en-tête, commencer exactement où finit la
/// précédente, et la dernière doit finir exactement à la fin de la zone (tags de fin
/// reconnus retirés). Le fichier est lu en flux, en-têtes de 4 octets puis sauts.
pub(crate) fn mpeg_audio_span(path: &Path) -> std::io::Result<Option<std::ops::Range<u64>>> {
    use std::io::{BufReader, Read, Seek, SeekFrom};
    let mut file = fs::File::open(path)?;
    let len = file.metadata()?.len();
    let mut head = Vec::with_capacity(10);
    (&mut file).take(10).read_to_end(&mut head)?;
    let Some(start) = id3v2_end(&head) else {
        return Ok(None);
    };
    let start = start as u64;
    if start >= len {
        return Ok(None);
    }
    let end = audio_end(&mut file, start, len)?;
    if end <= start {
        return Ok(None);
    }
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let mut position = start;
    while position < end {
        let mut header = [0u8; 4];
        if end - position < 4 {
            return Ok(None);
        }
        match reader.read_exact(&mut header) {
            Ok(()) => {}
            // Fichier raccourci pendant la lecture : pas une zone de trames.
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(error) => return Err(error),
        }
        let Some(frame) = studio_frame_len(header) else {
            return Ok(None);
        };
        position += frame;
        if position > end {
            return Ok(None);
        }
        reader.seek_relative(i64::try_from(frame - 4).unwrap_or(0))?;
    }
    Ok(Some(start..end))
}

/// Les deux éditeurs et l'envoi passent ici pour conserver les trames sans les tags.
pub(crate) fn copy_mp3_without_id3(source: &Path, output: &Path) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    let span = mpeg_audio_span(source)?.ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid MPEG frames")
    })?;
    let mut input = fs::File::open(source)?;
    input.seek(SeekFrom::Start(span.start))?;
    let mut copy = fs::File::create(output)?;
    let copied = std::io::copy(&mut input.take(span.end - span.start), &mut copy)?;
    if copied != span.end - span.start {
        return Err(std::io::ErrorKind::UnexpectedEof.into());
    }
    Ok(())
}

/// Décide si l'asset peut être copié verbatim (aucun ré-encodage) : MP3 natif
/// mono 44.1 kHz, niveau dans la bande morte (`LoudnessAction::None`) et
/// silences déjà conformes au `silence_mode` demandé, toutes les trames conformes et décodables
/// sans erreur.
///
/// `decodes_cleanly` répond à la dernière condition, **évaluée en dernier** et
/// seulement si les autres tiennent : un décodage de contrôle (menus), ou le fait
/// `Clean` de l'analyse du son (graphe).
pub(crate) fn audio_can_copy_verbatim(
    source: &Path,
    action: &LoudnessAction,
    measured_edges: Option<(f64, f64)>,
    silence_mode: SilenceMode,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
    decodes_cleanly: impl FnOnce() -> bool,
) -> std::io::Result<bool> {
    let unchanged_level = match action {
        LoudnessAction::None => true,
        LoudnessAction::Gain { gain_db } => *gain_db == 0.0,
        LoudnessAction::GainLimit { .. } | LoudnessAction::Uncorrectable { .. } => false,
    };
    if !unchanged_level {
        return Ok(false);
    }
    if !silence_is_already_conform(
        measured_edges,
        silence_mode,
        leading_silence_sec,
        trailing_silence_sec,
    ) {
        return Ok(false);
    }
    if mpeg_audio_span(source)?.is_none() {
        return Ok(false);
    }
    // Les en-têtes ne disent rien des données de chaque trame : le décodage de contrôle ne
    // porte que sur les fichiers qui, sinon, seraient copiés.
    Ok(decodes_cleanly())
}

/// Silences conformes au mode demandé, sans aucune opération de silence requise :
/// - `Off` → rien à poser, conforme ;
/// - `Add` → copie uniquement si les deux durées n'ajoutent aucun silence ;
/// - `Normalize` → conforme uniquement si les bords mesurés sont déjà ≈ `EDGE_SILENCE_SEC`.
fn silence_is_already_conform(
    measured_edges: Option<(f64, f64)>,
    silence_mode: SilenceMode,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
) -> bool {
    match silence_mode {
        SilenceMode::Off => true,
        SilenceMode::Add => {
            !adds_silence(leading_silence_sec) && !adds_silence(trailing_silence_sec)
        }
        SilenceMode::Normalize => match measured_edges {
            Some((leading, trailing)) => {
                (leading - normalized_silence_duration_sec(leading_silence_sec)).abs()
                    <= VERBATIM_EDGE_TOLERANCE_SEC
                    && (trailing - normalized_silence_duration_sec(trailing_silence_sec)).abs()
                        <= VERBATIM_EDGE_TOLERANCE_SEC
            }
            None => false,
        },
    }
}

fn adds_silence(seconds: f64) -> bool {
    normalized_silence_duration_sec(seconds) > 0.001
}

/// Paramètres d'encodage MP3 du pack natif : mono, 44,1 kHz, `libmp3lame` q5,
/// sans métadonnée ni tag ID3.
///
/// Extraits pour que l'export avancé encode **exactement** comme le mode Libre.
/// Il ne peut pas réutiliser `encode_audio_asset` telle quelle : elle dérive son
/// nom de sortie d'un rôle et de l'horloge (`processed_audio_output_name`),
/// alors que l'export avancé exige une destination dérivée de la seule clé de
/// tâche. Les paramètres de l'encodeur, eux, n'existent qu'ici.
///
/// Le muxer est demandé **explicitement** (`-f mp3`) au lieu d'être déduit de
/// l'extension du fichier de sortie. C'est le même muxer qu'un `.mp3` choisit,
/// donc la sortie du mode Libre est inchangée ; mais une destination adressée
/// par une clé de tâche n'a pas d'extension, et faire dépendre le format d'un
/// nom de fichier est exactement ce qu'il faut éviter.
pub(crate) fn mp3_encode_args(source: &Path, output: &Path, filters: &str) -> Vec<String> {
    vec![
        "-y".to_string(),
        "-i".to_string(),
        source.to_string_lossy().to_string(),
        "-ac".to_string(),
        "1".to_string(),
        "-ar".to_string(),
        "44100".to_string(),
        DEVICE_ENCODE_SWR_ARGS[0].to_string(),
        DEVICE_ENCODE_SWR_ARGS[1].to_string(),
        "-c:a".to_string(),
        "libmp3lame".to_string(),
        "-q:a".to_string(),
        "5".to_string(),
        "-map_metadata".to_string(),
        "-1".to_string(),
        "-id3v2_version".to_string(),
        "0".to_string(),
        "-map".to_string(),
        audio_stream_specifier(None),
        "-af".to_string(),
        filters.to_string(),
        "-f".to_string(),
        "mp3".to_string(),
        output.to_string_lossy().to_string(),
    ]
}

#[cfg(test)]
pub(crate) fn audio_filters(options: &CanonicalOptions) -> String {
    audio_filters_with_duration(options, EDGE_SILENCE_SEC)
}

#[cfg(test)]
pub(crate) fn audio_filters_with_duration(
    options: &CanonicalOptions,
    silence_duration_sec: f64,
) -> String {
    audio_filters_with_action(options, silence_duration_sec, &LoudnessAction::None)
}

#[cfg(test)]
pub(crate) fn audio_filters_with_action(
    options: &CanonicalOptions,
    silence_duration_sec: f64,
    action: &LoudnessAction,
) -> String {
    audio_filters_with_durations(options, silence_duration_sec, silence_duration_sec, action)
}

#[cfg(test)]
pub(crate) fn audio_filters_with_durations(
    options: &CanonicalOptions,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
    action: &LoudnessAction,
) -> String {
    audio_filter_chain(
        options,
        leading_silence_sec,
        trailing_silence_sec,
        action,
        None,
    )
}

/// Construit la chaîne de filtres audio natifs : mono, correction de niveau
/// planifiée par `audio_norm`, puis silence final selon le mode demandé.
#[cfg(test)]
fn audio_filter_chain(
    options: &CanonicalOptions,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
    action: &LoudnessAction,
    edge_filters: Option<&EdgeSilenceFilters>,
) -> String {
    audio_filter_chain_for(
        options.silence_mode,
        leading_silence_sec,
        trailing_silence_sec,
        action,
        edge_filters,
        DownmixLaw::Ordinary,
    )
}

/// La chaîne T1 → T5b, paramétrée par le seul mode de silence.
///
/// Le projet avancé n'a pas de `CanonicalOptions` : ses options d'harmonisation
/// et de silences arrivent en paramètres d'appel de l'export. La chaîne, elle,
/// doit rester la même — c'est elle que le plan de conversion haché décrit,
/// filtre par filtre.
pub(crate) fn audio_filter_chain_for(
    silence_mode: SilenceMode,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
    action: &LoudnessAction,
    edge_filters: Option<&EdgeSilenceFilters>,
    downmix: DownmixLaw,
) -> String {
    let mut filters = Vec::new();
    if matches!(silence_mode, SilenceMode::Normalize) {
        if let Some(edge_filters) = edge_filters {
            filters.extend(edge_filters.pre_filters.clone());
        }
    }
    filters.push(downmix.encode_filter().to_string());
    filters.extend(build_loudness_filters(action));
    match silence_mode {
        SilenceMode::Off => {}
        SilenceMode::Add => {
            let leading_silence_sec = normalized_silence_duration_sec(leading_silence_sec);
            let trailing_silence_sec = normalized_silence_duration_sec(trailing_silence_sec);
            if adds_silence(leading_silence_sec) {
                filters.push(format!("adelay={}", (leading_silence_sec * 1000.0).round()));
            }
            if adds_silence(trailing_silence_sec) {
                filters.push(format!(
                    "apad=pad_dur={}",
                    format_ffmpeg_seconds(trailing_silence_sec)
                ));
            }
        }
        SilenceMode::Normalize => {
            if let Some(edge_filters) = edge_filters {
                filters.extend(edge_filters.post_filters.clone());
            } else {
                filters.extend(
                    build_edge_silence_filters_with_targets(
                        0.0,
                        0.0,
                        leading_silence_sec,
                        trailing_silence_sec,
                    )
                    .post_filters,
                );
            }
        }
    }
    filters.join(",")
}

/// Filtres de la mesure de volume qui décide du gain, commune aux deux éditeurs.
///
/// Le volume se mesure **sans les silences de bord**, quel que soit le mode de
/// silences : ce mode ne règle que ce qu'on fait des bords en sortie. Sur un son
/// court, les bords pèsent dans l'intégré et pourraient, mesurés, faire tomber
/// dans la bande morte un son qui en sort. Bords illisibles : mesure du son
/// entier.
pub(crate) fn loudness_measure_filters(
    measured_edges: Option<(f64, f64)>,
    leading_silence_sec: f64,
    trailing_silence_sec: f64,
    downmix: DownmixLaw,
) -> Vec<String> {
    let mut filters = measured_edges
        .map(|(leading, trailing)| {
            build_edge_silence_filters_with_targets(
                leading,
                trailing,
                leading_silence_sec,
                trailing_silence_sec,
            )
            .pre_filters
        })
        .unwrap_or_default();
    filters.push(downmix.filter().to_string());
    filters
}

pub(crate) fn audio_silent_warning(role: String, label: MessageLabel) -> NativeGenerationWarning {
    NativeGenerationWarning {
        code: codes::AUDIO_SILENT_KEPT.to_string(),
        role,
        label: label.to_string(),
        message: UserMessage::new(codes::AUDIO_SILENT_KEPT)
            .param("label", label.value())
            .into_transport(),
        // Aucun niveau inventé pour un silence, ni gain à appliquer.
        initial_integrated_lufs: None,
        final_integrated_lufs: None,
        gain_db: 0.0,
        expected_limiting_db: 0.0,
    }
}

/// Avis jaune : le volume du son n'a pas pu être mesuré (résumé absent après un
/// succès de l'outil, ou niveau non fini). Le son est gardé tel quel, sans
/// harmonisation. Même forme que l'avis de silence : aucune mesure inventée.
pub(crate) fn audio_level_unmeasured_warning(
    role: String,
    label: MessageLabel,
) -> NativeGenerationWarning {
    NativeGenerationWarning {
        code: codes::AUDIO_LEVEL_UNMEASURED_KEPT.to_string(),
        role,
        label: label.to_string(),
        message: UserMessage::new(codes::AUDIO_LEVEL_UNMEASURED_KEPT)
            .param("label", label.value())
            .into_transport(),
        initial_integrated_lufs: None,
        final_integrated_lufs: None,
        gain_db: 0.0,
        expected_limiting_db: 0.0,
    }
}

/// Avis de mono sans mesure de gain, commun à tous les rapports.
pub(crate) fn mono_warning(
    verdict: crate::support::audio_norm::mono_compat::MonoVerdict,
    role: String,
    label: MessageLabel,
) -> Option<NativeGenerationWarning> {
    let code = verdict.notice_code()?;
    Some(NativeGenerationWarning {
        code: code.to_string(),
        role,
        label: label.to_string(),
        message: UserMessage::new(code)
            .param("label", label.value())
            .into_transport(),
        initial_integrated_lufs: None,
        final_integrated_lufs: None,
        gain_db: 0.0,
        expected_limiting_db: 0.0,
    })
}

/// Avis jaune d'agrégation : `count` sons du pack inclus `label` ne sont pas au format de
/// la Lunii. Ils restent tels quels dans le ZIP et seront convertis à l'envoi. Aucune
/// mesure : même forme que l'avis de volume non mesuré.
pub(crate) fn included_pack_converted_at_send_warning(
    role: String,
    label: MessageLabel,
    count: usize,
) -> NativeGenerationWarning {
    NativeGenerationWarning {
        code: codes::AUDIO_INCLUDED_PACK_CONVERTED.to_string(),
        role,
        label: label.to_string(),
        message: UserMessage::new(codes::AUDIO_INCLUDED_PACK_CONVERTED)
            .param("label", label.value())
            .param("count", count.to_string())
            .into_transport(),
        initial_integrated_lufs: None,
        final_integrated_lufs: None,
        gain_db: 0.0,
        expected_limiting_db: 0.0,
    }
}

/// L'avertissement montré à l'auteur, commun aux deux chaînes : seul le
/// libellé change — une entrée de l'arbre ici, un Écran dans le graphe.
///
/// Le niveau final se lit par l'analyse de la sortie (enveloppe, puis passe B en mode
/// `Strict`), dont le contexte garde le résultat. Échec : pas de niveau final.
pub(crate) fn harmonization_warning(
    analysis: &AnalysisContext,
    output: &Path,
    role: String,
    label: MessageLabel,
    pending: HarmonizationNotice,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> NativeGenerationWarning {
    let final_integrated_lufs = measure_prepared_output_loudness(analysis, output, should_cancel);
    let message = if pending.code == NOTICE_NEAR_MUTE_BOOST {
        UserMessage::new(codes::AUDIO_NEAR_MUTE_BOOST)
            .param("label", label.value())
            .into_transport()
    } else {
        UserMessage::new(codes::AUDIO_STRONG_LIMITING)
            .param("label", label.value())
            .into_transport()
    };
    NativeGenerationWarning {
        code: pending.code.to_string(),
        role,
        label: label.to_string(),
        message,
        initial_integrated_lufs: Some(pending.initial_integrated_lufs),
        final_integrated_lufs,
        gain_db: pending.gain_db,
        expected_limiting_db: pending.expected_limiting_db,
    }
}

fn measure_prepared_output_loudness(
    analysis: &AnalysisContext,
    output: &Path,
    should_cancel: &(dyn Fn() -> bool + Sync),
) -> Option<f64> {
    let (sha, _) = super::advanced::digest::sha256_file(output).ok()?;
    let digest = {
        let mut bytes = [0_u8; 32];
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(sha.get(index * 2..index * 2 + 2)?, 16).ok()?;
        }
        bytes
    };
    let request = AnalysisRequest {
        source: output,
        content_sha256: digest,
        stream_rank: None,
        measures: MeasureSet::WITH_ENVELOPE,
        downmix: DownmixLaw::Ordinary,
        sharing: Sharing::Shared,
        deadline: pass_deadline(DEFAULT_TOOL_DEADLINE),
    };
    let analysed = analyze(analysis, &request, should_cancel).ok()?;
    let mut filters = match analysed.edges()? {
        EdgeMeasure::Measured { leading, trailing } => {
            build_edge_silence_filters_with_targets(leading, trailing, 0.0, 0.0).pre_filters
        }
        EdgeMeasure::AllSilence | EdgeMeasure::Unreadable => Vec::new(),
    };
    filters.push(DEVICE_DOWNMIX_FILTER.to_string());
    let level_request = AnalysisRequest {
        deadline: pass_deadline(DEFAULT_TOOL_DEADLINE),
        measures: MeasureSet::BASE,
        ..request
    };
    match loudness(
        analysis,
        &analysed,
        &level_request,
        &filters,
        LoudnessMode::Strict,
        should_cancel,
    ) {
        // Le silence numérique n'est pas une mesure en mode strict.
        LoudnessOutcome::Measured(measure) => Some(measure.integrated_lufs),
        _ => None,
    }
}

/// Noms d'auteur entiers ; seuls les replis et le patron sont traduisibles.
pub(crate) fn generation_audio_label(name: &str, story: bool, step: Option<&str>) -> MessageLabel {
    let name = name.trim();
    let label = if name.is_empty() {
        if story {
            MessageLabel::literal(
                "Histoire sans titre",
                codes::GENERATION_AUDIO_UNTITLED_STORY_LABEL,
            )
        } else {
            MessageLabel::literal(
                "Menu sans titre",
                codes::GENERATION_AUDIO_UNTITLED_MENU_LABEL,
            )
        }
    } else {
        MessageLabel::data(name)
    };
    match step.map(str::trim).filter(|step| !step.is_empty()) {
        Some(step) => MessageLabel::new(
            format!("{label} — {step}"),
            UserMessage::new(codes::GENERATION_AUDIO_STEP_LABEL)
                .param("story", label.value())
                .param("step", step),
        ),
        None => label,
    }
}

pub(crate) fn stage_audio_label(name: &str) -> MessageLabel {
    if name.trim().is_empty() {
        MessageLabel::literal("Écran sans nom", codes::GENERATION_AUDIO_UNNAMED_LABEL)
    } else {
        MessageLabel::data(name.trim())
    }
}

fn normalized_silence_duration_sec(value: f64) -> f64 {
    if value.is_finite() && value >= 0.0 {
        value
    } else {
        EDGE_SILENCE_SEC
    }
}

fn format_ffmpeg_seconds(value: f64) -> String {
    let formatted = format!("{:.3}", value);
    let trimmed = formatted
        .trim_end_matches('0')
        .trim_end_matches('.')
        .to_string();
    if trimmed.is_empty() {
        "0".to_string()
    } else {
        trimmed
    }
}

pub(crate) fn hashed_asset_name(bytes: &[u8], extension: &str) -> String {
    format!("{:x}.{}", Sha1::digest(bytes), extension)
}

#[cfg(test)]
pub(crate) fn processed_audio_output_name(role: &str) -> String {
    let sanitized = sanitize_stage_label(role);
    let prefix: String = sanitized.chars().take(48).collect();
    let prefix = if prefix.is_empty() {
        "audio".to_string()
    } else {
        prefix
    };
    format!(
        "{}_{:x}_{}.mp3",
        prefix,
        Sha1::digest(role.as_bytes()),
        now_millis()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::support::audio_norm::MAX_LIMITING_DB;

    #[test]
    fn warning_label_stays_raw_while_only_its_message_parameter_is_translated() {
        for (role, raw, code) in [
            (
                "rootAudio",
                "Accueil du pack",
                codes::GENERATION_AUDIO_ROOT_LABEL,
            ),
            (
                "nightModeAudio",
                "Mode nuit",
                codes::GENERATION_AUDIO_NIGHT_LABEL,
            ),
        ] {
            let pending = HarmonizationNotice {
                code: NOTICE_NEAR_MUTE_BOOST,
                initial_integrated_lufs: -50.0,
                gain_db: 20.0,
                expected_limiting_db: 0.0,
            };
            let warning = harmonization_warning(
                &AnalysisContext::new(PathBuf::from("/missing/ffmpeg")),
                Path::new("/missing/audio"),
                role.to_string(),
                MessageLabel::literal(raw, code),
                pending.clone(),
                &|| false,
            );
            let serialized = serde_json::to_value(&warning).unwrap();
            assert_eq!(serialized["label"], raw);
            let message: UserMessage = serde_json::from_str(&warning.message).unwrap();
            assert_eq!(message.params["label"]["code"], code);
            // An advanced asset can have the same technical role as rootAudio:
            // its author-supplied stage name must stay literal.
            let authored = harmonization_warning(
                &AnalysisContext::new(PathBuf::from("/missing/ffmpeg")),
                Path::new("/missing/audio"),
                role.to_string(),
                MessageLabel::data("Titre choisi"),
                pending,
                &|| false,
            );
            let message: UserMessage = serde_json::from_str(&authored.message).unwrap();
            assert_eq!(authored.label, "Titre choisi");
            assert_eq!(message.params["label"], "Titre choisi");
        }
    }

    #[test]
    fn verbatim_silence_conform_in_off_mode() {
        // Off : on ne touche pas aux silences -> conforme, quels que soient les bords.
        assert!(silence_is_already_conform(
            None,
            SilenceMode::Off,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC
        ));
        assert!(silence_is_already_conform(
            Some((1.0, 1.0)),
            SilenceMode::Off,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC
        ));
    }

    #[test]
    fn verbatim_silence_never_conform_in_add_mode() {
        // Add ajoute toujours du silence -> jamais de copie verbatim.
        assert!(!silence_is_already_conform(
            Some((EDGE_SILENCE_SEC, EDGE_SILENCE_SEC)),
            SilenceMode::Add,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC
        ));
    }

    #[test]
    fn verbatim_silence_conform_in_normalize_only_when_edges_are_target_duration() {
        // Bords déjà ≈ EDGE_SILENCE_SEC (dans la tolérance) -> conforme.
        assert!(silence_is_already_conform(
            Some((EDGE_SILENCE_SEC, EDGE_SILENCE_SEC - 0.02)),
            SilenceMode::Normalize,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC
        ));
        // Bords trop longs -> traitement requis.
        assert!(!silence_is_already_conform(
            Some((1.0, EDGE_SILENCE_SEC)),
            SilenceMode::Normalize,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC
        ));
        // Bords absents (pas de silence du tout) -> traitement requis.
        assert!(!silence_is_already_conform(
            Some((0.0, 0.0)),
            SilenceMode::Normalize,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC
        ));
        // Mesure illisible -> on traite par sécurité.
        assert!(!silence_is_already_conform(
            None,
            SilenceMode::Normalize,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC
        ));
    }

    fn options_with_silence(mode: SilenceMode) -> CanonicalOptions {
        CanonicalOptions {
            silence_mode: mode,
            ..Default::default()
        }
    }

    #[test]
    fn strong_limiting_becomes_a_non_blocking_warning() {
        let action = plan_loudness_fix(-32.0, 0.0);
        let warning = harmonization_notice(-32.0, &action).expect("avertissement attendu");
        assert_eq!(warning.code, "AUDIO_STRONG_LIMITING");
        assert_eq!(warning.gain_db, 18.0);
        assert_eq!(warning.expected_limiting_db, 20.0);
    }

    /// Toudou « Cache-cache dans un arbre » : source déjà chaude (+4,3 après
    /// passage en mono), aucun gain. Le limiteur protège le plafond ; ce n'est
    /// pas l'harmonisation qui l'a imposé, rien n'est signalé.
    #[test]
    fn hot_source_limited_without_gain_is_not_signalled() {
        let action = plan_loudness_fix(-15.7, 4.3);
        assert!(matches!(
            action,
            LoudnessAction::GainLimit { gain_db, expected_limiting_db }
                if gain_db == 0.0 && expected_limiting_db > MAX_LIMITING_DB
        ));
        assert!(harmonization_notice(-15.7, &action).is_none());
    }

    /// Toudou « Toudou dit non » : le gain s'arrête au budget, rien à signaler.
    #[test]
    fn narration_capped_at_budget_is_not_signalled() {
        let action = plan_loudness_fix(-16.5, 2.4);
        assert!(harmonization_notice(-16.5, &action).is_none());
    }

    #[test]
    fn near_mute_audio_becomes_a_non_blocking_warning() {
        let action = plan_loudness_fix(-50.0, -55.0);
        let warning = harmonization_notice(-50.0, &action).expect("avertissement attendu");
        assert_eq!(warning.code, "AUDIO_NEAR_MUTE_BOOST");
        assert_eq!(warning.gain_db, 36.0);
    }

    #[test]
    fn real_strongly_dynamic_audio_is_encoded_with_a_warning() {
        let Ok(ffmpeg) = crate::support::ffmpeg::get_ffmpeg_path() else {
            return;
        };
        let temp_dir = std::env::temp_dir().join(format!(
            "story_studio_audio_warning_test_{}_{}",
            now_millis(),
            uuid::Uuid::new_v4()
        ));
        let processed_dir = temp_dir.join("processed");
        fs::create_dir_all(&processed_dir).expect("create audio warning test dir");
        let input = temp_dir.join("strongly-dynamic.wav");
        let source = "aevalsrc=0.025*sin(2*PI*440*t)+if(lt(mod(t\\,2)\\,0.001)\\,0.8*sin(2*PI*880*t)\\,0):s=44100:d=8";
        let status = Command::new(&ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i"])
            .arg(source)
            .arg("-y")
            .arg(&input)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .expect("run ffmpeg fixture generation");
        assert!(status.success(), "generate strongly dynamic fixture");

        let options = CanonicalOptions {
            silence_mode: SilenceMode::Off,
            harmonize_loudness: true,
            ..Default::default()
        };
        let prepared = menus_single_sound_for_tests(
            input.to_string_lossy().as_ref(),
            &ffmpeg,
            &processed_dir,
            &options,
            EDGE_SILENCE_SEC,
            EDGE_SILENCE_SEC,
            (
                "root/Histoire dynamique#test/storyAudio",
                MessageLabel::data("Histoire dynamique"),
            ),
        )
        .expect("strongly dynamic audio must not block generation");
        let warning = prepared.warnings.first().expect("audio warning expected");
        let final_lufs = warning
            .final_integrated_lufs
            .expect("final loudness should be measured");
        assert_eq!(warning.code, "AUDIO_STRONG_LIMITING");
        assert!(warning.expected_limiting_db > MAX_LIMITING_DB);
        assert!((-20.0..=-10.0).contains(&final_lufs), "final={final_lufs}");
        assert!(matches!(
            prepared.preparation,
            AudioPreparation::Encoded { .. }
        ));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn filter_chain_applies_volume_only_for_a_gain_action() {
        let options = options_with_silence(SilenceMode::Off);
        // Volume conforme / harmonisation off -> action None -> pas de filtre volume.
        let none = audio_filters_with_action(&options, EDGE_SILENCE_SEC, &LoudnessAction::None);
        assert!(
            !none.contains("volume="),
            "pas de filtre volume attendu : {none}"
        );
        // Volume à corriger -> filtre volume présent.
        let gain = audio_filters_with_action(
            &options,
            EDGE_SILENCE_SEC,
            &LoudnessAction::Gain { gain_db: 4.0 },
        );
        assert!(gain.contains("volume="), "filtre volume attendu : {gain}");
    }

    #[test]
    fn silence_filters_are_independent_of_loudness_action() {
        // Orthogonalité : pour un même mode de silence, les filtres de silence
        // sont identiques que le volume soit corrigé ou non.
        let strip_volume = |chain: &str| {
            chain
                .split(',')
                .filter(|f| !f.starts_with("volume="))
                .collect::<Vec<_>>()
                .join(",")
        };
        for mode in [SilenceMode::Off, SilenceMode::Add, SilenceMode::Normalize] {
            let options = options_with_silence(mode);
            let none = audio_filters_with_action(&options, EDGE_SILENCE_SEC, &LoudnessAction::None);
            let gain = audio_filters_with_action(
                &options,
                EDGE_SILENCE_SEC,
                &LoudnessAction::Gain { gain_db: 3.0 },
            );
            assert_eq!(strip_volume(&none), strip_volume(&gain), "mode {mode:?}");
        }
    }

    #[test]
    fn silence_modes_emit_expected_silence_filters() {
        let none = &LoudnessAction::None;
        let off = audio_filters_with_action(
            &options_with_silence(SilenceMode::Off),
            EDGE_SILENCE_SEC,
            none,
        );
        assert!(
            !off.contains("adelay") && !off.contains("apad") && !off.contains("atrim"),
            "Off ne touche pas aux silences : {off}"
        );

        let add = audio_filters_with_action(
            &options_with_silence(SilenceMode::Add),
            EDGE_SILENCE_SEC,
            none,
        );
        assert!(
            add.contains("adelay") && add.contains("apad"),
            "Add ajoute du silence : {add}"
        );

        let normalize = audio_filters_with_action(
            &options_with_silence(SilenceMode::Normalize),
            EDGE_SILENCE_SEC,
            none,
        );
        assert!(
            normalize.contains("apad") || normalize.contains("atrim"),
            "Normalize cale les bords : {normalize}"
        );
    }

    #[test]
    fn split_silence_durations_emit_independent_filters() {
        let chain = audio_filters_with_durations(
            &options_with_silence(SilenceMode::Add),
            0.2,
            0.7,
            &LoudnessAction::None,
        );
        assert!(chain.contains("adelay=200"), "début indépendant : {chain}");
        assert!(
            chain.contains("apad=pad_dur=0.7"),
            "fin indépendante : {chain}"
        );
    }

    /// Harnais manuel : ré-encode des fichiers source via le vrai pipeline
    /// (mesure → plan_loudness_fix → chaîne de filtres → MP3), en mode Normalize +
    /// harmonisation. No-op sauf si les variables d'env sont posées :
    ///   SS_REENCODE_INPUTS = chemins source séparés par `|`
    ///   SS_REENCODE_OUTDIR = dossier de sortie (new_<i>.mp3)
    ///   SS_FFMPEG          = chemin de ffmpeg.exe
    #[test]
    #[ignore = "requires SS_REENCODE_INPUTS, SS_REENCODE_OUTDIR and SS_FFMPEG"]
    fn reencode_sample_from_env() {
        let inputs = std::env::var("SS_REENCODE_INPUTS").expect("SS_REENCODE_INPUTS");
        let outdir = std::env::var("SS_REENCODE_OUTDIR").expect("SS_REENCODE_OUTDIR");
        let ffmpeg = std::env::var("SS_FFMPEG").expect("SS_FFMPEG");
        let ffmpeg = PathBuf::from(ffmpeg);
        let outdir = PathBuf::from(outdir);
        let processed = outdir.join("_processed");
        fs::create_dir_all(&processed).unwrap();
        let options = CanonicalOptions {
            silence_mode: SilenceMode::Normalize,
            harmonize_loudness: true,
            ..Default::default()
        };
        for (i, path) in inputs.split('|').enumerate() {
            let path = path.trim();
            if path.is_empty() {
                continue;
            }
            let role = format!("sample{i}");
            let prep = menus_single_sound_for_tests(
                path,
                &ffmpeg,
                &processed,
                &options,
                EDGE_SILENCE_SEC,
                EDGE_SILENCE_SEC,
                (&role, MessageLabel::data(&role)),
            )
            .unwrap_or_else(|e| panic!("prepare {path} failed: {e}"));
            let dest = outdir.join(format!("new_{i}.mp3"));
            let src = match prep.preparation {
                AudioPreparation::Encoded { output } => output,
                AudioPreparation::Verbatim { source } => source,
            };
            fs::copy(&src, &dest).unwrap();
            eprintln!("OK {path} -> {}", dest.display());
        }
    }
}
