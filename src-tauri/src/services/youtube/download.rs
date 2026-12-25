//! Téléchargement de l'audio d'une vidéo : `yt-dlp -x --audio-format best` avec le
//! ffmpeg embarqué. La piste audio d'origine est gardée telle quelle (m4a/AAC,
//! opus…), copiée sans réencodage ; l'extension réelle n'est connue qu'après le
//! téléchargement. Une vidéo sans piste audio est une erreur. Sortie bornée au cache privé de l'application (le frontend
//! la copie ensuite dans le projet/session, comme pour le podcast).

use crate::support::user_message;
use crate::support::user_message::codes;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::error::{classify_failure, YoutubeError, YoutubeErrorCode};
use super::info_cache;
use super::metadata::validate_youtube_url;
use super::process::run_command_with_timeout;
use super::tool::{pace_analysis, Ytdlp, SLEEP_REQUESTS};
use crate::support::ffmpeg::get_ffmpeg_path;
use crate::support::media_formats::{is_audio_path, is_video_container_path};
use crate::support::paths::path_for_frontend;

/// Garde-fou de taille par vidéo (cohérent avec le plafond média podcast).
const MAX_FILESIZE: &str = "300M";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

pub fn download_audio(
    home: &Path,
    output_dir: &Path,
    custom: Option<&str>,
    video_url: &str,
    file_name: &str,
    audio_language: Option<&str>,
    emit: &dyn Fn(&str),
) -> Result<String, YoutubeError> {
    validate_youtube_url(video_url)?;
    let ytdlp = Ytdlp::prepare(home, custom, emit)?;

    let ffmpeg = get_ffmpeg_path()?;
    let ffmpeg_dir = ffmpeg.parent().ok_or_else(|| {
        user_message::UserMessage::new(codes::YOUTUBE_FFMPEG_FOLDER_NOT_FOUND)
            .with_detail("Dossier ffmpeg introuvable.".to_string())
            .into_transport()
    })?;

    std::fs::create_dir_all(output_dir).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::YOUTUBE_TEMP_FOLDER_CREATE_FAILED)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "Création du dossier temporaire impossible : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let stem = unique_stem(output_dir, file_name);
    // yt-dlp remplace `%(ext)s` : l'extension finale dépend de la piste d'origine.
    let out_template = output_dir.join(format!("{}.%(ext)s", stem));
    let format_selector = audio_format_selector(audio_language);

    // Une analyse récente évite de réinterroger l'API de lecture ; sinon, cette
    // vidéo est analysée ici et l'appel est espacé des précédents.
    let info_dir = info_cache::info_dir(output_dir);
    let video_id = info_cache::video_id_from_url(video_url);
    let cached_info = video_id
        .as_deref()
        .and_then(|id| info_cache::fresh(&info_dir, id));
    let source: Vec<OsString> = match &cached_info {
        Some(path) => vec!["--load-info-json".into(), path.into()],
        None => {
            pace_analysis();
            vec!["--".into(), video_url.into()]
        }
    };

    emit(codes::YOUTUBE_DOWNLOADING_AUDIO_TRANSPORT);
    let mut cmd = ytdlp.command();
    cmd.args([
        "--no-playlist".as_ref(),
        "--sleep-requests".as_ref(),
        SLEEP_REQUESTS.as_ref(),
        "--max-filesize".as_ref(),
        MAX_FILESIZE.as_ref(),
        "-f".as_ref(),
        format_selector.as_ref(),
        "--ffmpeg-location".as_ref(),
        ffmpeg_dir.as_os_str(),
        "-o".as_ref(),
        out_template.as_os_str(),
    ]);
    cmd.args(extraction_arguments());
    cmd.args(&source);

    let result = run_command_with_timeout(
        cmd,
        DOWNLOAD_TIMEOUT,
        codes::YOUTUBE_DOWNLOAD_SERVICE_LABEL_TRANSPORT,
    );
    // Une analyse sert à un seul téléchargement : réussi, il est inutile de la
    // garder ; échoué, elle est suspecte.
    if let Some(id) = video_id.as_deref().filter(|_| cached_info.is_some()) {
        info_cache::remove(&info_dir, id);
    }
    let output = match result {
        Ok(output) => output,
        Err(err) => {
            cleanup_stem_files(output_dir, &stem);
            return Err(err.into());
        }
    };
    if !output.status.success() {
        cleanup_stem_files(output_dir, &stem);
        return Err(classify_failure(
            &String::from_utf8_lossy(&output.stderr),
            codes::YOUTUBE_DOWNLOAD_IMPOSSIBLE_TRANSPORT,
        ));
    }
    let Some(dest) = resolve_output(output_dir, &stem) else {
        cleanup_stem_files(output_dir, &stem);
        // yt-dlp sort sans erreur lorsqu'il saute un fichier trop volumineux.
        let stdout = String::from_utf8_lossy(&output.stdout);
        let failure = classify_failure(&stdout, codes::YOUTUBE_DOWNLOAD_IMPOSSIBLE_TRANSPORT);
        if failure.code == YoutubeErrorCode::TooLarge {
            return Err(failure);
        }
        return Err(
            user_message::UserMessage::new(codes::YOUTUBE_AUDIO_OUTPUT_MISSING)
                .with_detail("yt-dlp n'a produit aucun fichier audio.".to_string())
                .into_transport()
                .into(),
        );
    };
    Ok(path_for_frontend(&dest))
}

/// Extraction de la piste audio **sans réencodage** : `--audio-format best` fait
/// copier le flux tel quel (AAC → m4a, Opus → opus, Vorbis → ogg). Jamais de
/// `--audio-format mp3` ni de `--audio-quality` : l'app n'encode avec perte
/// qu'à la génération du pack.
fn extraction_arguments() -> [&'static str; 3] {
    ["-x", "--audio-format", "best"]
}

/// Fichier réellement produit pour ce radical : un fichier non vide dont
/// l'extension est dans la liste des formats lus (les `.part`, `.ytdl` et
/// l'éventuel conteneur d'origine non converti sont ignorés). Les autres
/// fichiers du radical sont supprimés. `None` si rien d'exploitable.
fn resolve_output(dir: &Path, stem: &str) -> Option<PathBuf> {
    let prefix = format!("{}.", stem);
    let mut candidates: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            let path = entry.path();
            let meta = entry.metadata().ok()?;
            let usable = name.starts_with(&prefix)
                && meta.is_file()
                && meta.len() > 0
                && is_audio_path(&path)
                // Vidéo restée sans extraction du son : pas une sortie de yt-dlp.
                && !is_video_container_path(&path);
            usable.then(|| (meta.modified().unwrap_or(std::time::UNIX_EPOCH), path))
        })
        .collect();
    candidates.sort();
    let (_, chosen) = candidates.pop()?;
    for (_, other) in candidates {
        let _ = std::fs::remove_file(other);
    }
    Some(chosen)
}

/// Une langue explicitement choisie est préférée, puis le contrat historique
/// reprend la main si YouTube ne l'expose plus au moment du téléchargement.
/// La validation protège la syntaxe du sélecteur yt-dlp, même si la valeur vient
/// normalement des métadonnées produites par ce même outil.
fn audio_format_selector(language: Option<&str>) -> String {
    let language = language.map(str::trim).filter(|value| {
        !value.is_empty()
            && value.len() <= 35
            && value
                .chars()
                .next()
                .is_some_and(|ch| ch.is_ascii_alphanumeric())
            && value
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
    });
    language
        .map(|value| format!("bestaudio[language={}]/bestaudio/best", value))
        .unwrap_or_else(|| "bestaudio/best".to_string())
}

/// Radical de fichier sûr et unique dans `dir` (mêmes règles que le podcast :
/// alphanum + `-_ `, borné à 80 caractères, défaut `video`).
pub(super) fn unique_stem(dir: &Path, name: &str) -> String {
    let mut base: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    base = base.trim().to_string();
    if base.chars().count() > 80 {
        base = base.chars().take(80).collect::<String>().trim().to_string();
    }
    if base.is_empty() {
        base = "video".to_string();
    }
    let mut candidate = base.clone();
    let mut counter = 1;
    while stem_has_files(dir, &candidate) {
        candidate = format!("{}-{}", base, counter);
        counter += 1;
    }
    candidate
}

fn stem_has_files(dir: &Path, stem: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    let prefix = format!("{}.", stem);
    entries.flatten().any(|entry| {
        entry
            .file_name()
            .to_str()
            .map(|name| name.starts_with(&prefix))
            .unwrap_or(false)
    })
}

fn cleanup_stem_files(dir: &Path, stem: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let prefix = format!("{}.", stem);
    for entry in entries.flatten() {
        let path = entry.path();
        let should_remove = entry
            .file_name()
            .to_str()
            .map(|name| name == stem || name.starts_with(&prefix))
            .unwrap_or(false);
        if should_remove && path.is_file() {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        audio_format_selector, cleanup_stem_files, extraction_arguments, resolve_output,
        unique_stem,
    };
    use std::path::PathBuf;
    use uuid::Uuid;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("story_studio_yt_dl_test_{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitizes_and_deduplicates() {
        let dir = temp_dir();
        assert_eq!(unique_stem(&dir, "a/b:c?"), "a_b_c_");
        assert_eq!(unique_stem(&dir, "   "), "video");

        std::fs::write(dir.join("clip.mp3"), b"x").unwrap();
        assert_eq!(unique_stem(&dir, "clip"), "clip-1");
        std::fs::write(dir.join("partial.webm.part"), b"x").unwrap();
        assert_eq!(unique_stem(&dir, "partial"), "partial-1");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn selects_requested_language_with_historical_fallback() {
        assert_eq!(
            audio_format_selector(Some("fr-CA")),
            "bestaudio[language=fr-CA]/bestaudio/best"
        );
        assert_eq!(audio_format_selector(None), "bestaudio/best");
        assert_eq!(audio_format_selector(Some("fr]/best")), "bestaudio/best");
        assert_eq!(audio_format_selector(Some("-fr")), "bestaudio/best");
        assert_eq!(audio_format_selector(Some("  ")), "bestaudio/best");
    }

    #[test]
    fn cleans_partial_files_for_stem() {
        let dir = temp_dir();
        std::fs::write(dir.join("clip.webm.part"), b"x").unwrap();
        std::fs::write(dir.join("clip.m4a"), b"x").unwrap();
        std::fs::write(dir.join("clip-1.mp3"), b"x").unwrap();

        cleanup_stem_files(&dir, "clip");

        assert!(!dir.join("clip.webm.part").exists());
        assert!(!dir.join("clip.m4a").exists());
        assert!(dir.join("clip-1.mp3").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extraction_copies_the_original_track_without_lossy_encoding() {
        let args = extraction_arguments();
        assert_eq!(args, ["-x", "--audio-format", "best"]);
        assert!(!args.contains(&"mp3"));
    }

    #[test]
    fn resolves_the_real_output_among_partial_and_foreign_files() {
        let dir = temp_dir();
        std::fs::write(dir.join("clip.webm.part"), b"x").unwrap();
        std::fs::write(dir.join("clip.info.json"), b"x").unwrap();
        std::fs::write(dir.join("clip.opus"), b"audio").unwrap();
        std::fs::write(dir.join("clip-1.m4a"), b"other").unwrap();
        assert_eq!(resolve_output(&dir, "clip"), Some(dir.join("clip.opus")));
        assert!(dir.join("clip-1.m4a").exists());

        std::fs::write(dir.join("empty.m4a"), b"").unwrap();
        assert_eq!(resolve_output(&dir, "empty"), None);
        assert_eq!(resolve_output(&dir, "absent"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn video_container_without_audio_conversion_is_not_an_output() {
        let dir = temp_dir();
        std::fs::write(dir.join("clip.mp4"), b"video").unwrap();
        assert_eq!(resolve_output(&dir, "clip"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
