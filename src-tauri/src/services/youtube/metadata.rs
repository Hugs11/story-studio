//! Listing d'une URL YouTube via `yt-dlp -J --flat-playlist` (rapide : ne résout
//! pas les formats). Le parsing JSON est isolé (`parse_list_json`, pur et testé) ;
//! l'exécution du binaire reste fine.

use crate::support::user_message;
use crate::support::user_message::codes;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use super::error::{classify_failure, YoutubeError, YoutubeErrorCode};
use super::info_cache;
use super::process::run_command_with_timeout;
use super::tool::{pace_analysis, ToolMode, Ytdlp, SLEEP_REQUESTS};
use super::{YoutubeAudioLanguages, YoutubeList, YoutubeVideo};

/// Taille fixe d'une page. La borne protège chaque appel sans imposer de
/// plafond global : l'UI peut demander autant de pages que nécessaire.
pub(super) const LIST_PAGE_SIZE: usize = 400;
const LIST_TIMEOUT: Duration = Duration::from_secs(120);
const AUDIO_LANGUAGE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Lots courts : chaque vidéo coûte plusieurs requêtes espacées de
/// `SLEEP_REQUESTS`, et un blocage doit interrompre l'analyse au plus tôt.
const AUDIO_LANGUAGE_CHUNK_SIZE: usize = 10;

// Même exclusion que mediaSubscriptionSource.js ; exemples communs dans scripts/fixtures.
fn is_custom_channel_name(name: &str) -> bool {
    !matches!(
        name.to_ascii_lowercase().as_str(),
        "watch"
            | "playlist"
            | "shorts"
            | "embed"
            | "results"
            | "feed"
            | "live"
            | "channel"
            | "c"
            | "user"
            | "hashtag"
            | "premium"
            | "account"
            | "about"
            | "gaming"
            | "music"
            | "kids"
            | "t"
            | "redirect"
            | "signin"
            | "logout"
            | "upload"
            | "v"
            | "attribution_link"
            | "oembed"
            | "s"
            | "post"
            | "podcasts"
            | "clip"
            | "watch_popup"
            | "e"
            | "w"
            | "browse"
            | "trending"
            | "explore"
            | "search"
            | "movies"
            | "shared"
            | "storefront"
            | "feeds"
            | "live_chat"
    )
}

/// Valide qu'une URL est bien une URL YouTube (HTTP/HTTPS sur un domaine YouTube).
/// Évite d'utiliser yt-dlp comme téléchargeur générique d'un site arbitraire.
pub(super) fn validate_youtube_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::YOUTUBE_INVALID_URL)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "URL invalide : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(
            user_message::UserMessage::new(codes::YOUTUBE_URL_SCHEME_REFUSED)
                .with_detail("Seules les URL http/https sont autorisées.".to_string())
                .into_transport(),
        );
    }
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let ok = host == "youtu.be"
        || host == "youtube.com"
        || host.ends_with(".youtube.com")
        || host == "youtube-nocookie.com"
        || host.ends_with(".youtube-nocookie.com");
    if ok {
        Ok(())
    } else {
        Err(
            user_message::UserMessage::new(codes::YOUTUBE_URL_HOST_INVALID)
                .with_detail("Cette adresse n'est pas une URL YouTube.".to_string())
                .into_transport(),
        )
    }
}

/// Langues dans lesquelles demander les titres d'une liste. Fermées : seule
/// une valeur connue atteint les arguments de yt-dlp.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListLanguage {
    French,
    English,
    Italian,
}

impl ListLanguage {
    pub fn from_code(code: &str) -> Option<Self> {
        match code {
            "fr" => Some(Self::French),
            "en" => Some(Self::English),
            "it" => Some(Self::Italian),
            _ => None,
        }
    }

    fn extractor_args(self) -> &'static str {
        match self {
            Self::French => "youtube:lang=fr",
            Self::English => "youtube:lang=en",
            Self::Italian => "youtube:lang=it",
        }
    }
}

/// L'adresse désigne une chaîne ou une playlist, `watch?v=…&list=…` compris
/// (yt-dlp lit alors la playlist). Demander une langue peut faire échouer la
/// lecture d'une vidéo seule : dans le doute, l'adresse est traitée comme une vidéo.
pub(super) fn is_list_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url.trim()) else {
        return false;
    };
    if parsed
        .query_pairs()
        .any(|(key, value)| key == "list" && !value.is_empty())
    {
        return true;
    }
    if parsed.host_str() == Some("youtu.be") {
        return false;
    }
    let segments: Vec<_> = parsed
        .path_segments()
        .map(|parts| parts.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();
    // `/@chaîne/live` mène à la vidéo en direct.
    match segments.as_slice() {
        [.., "live"] => false,
        ["channel" | "c" | "user", _] | ["channel" | "c" | "user", _, _] => true,
        [name] | [name, _] => name.starts_with('@') || is_custom_channel_name(name),
        _ => false,
    }
}

/// Lit une liste dans la langue demandée puis, si YouTube refuse, une seule
/// fois sans langue : le résultat et la cause d'échec sont alors ceux d'une
/// lecture ordinaire (avec une langue, YouTube traduit aussi ses messages
/// d'erreur). `read` rend `Ok(Err(…))` pour un refus et `Err(…)` pour un
/// dépassement de délai ou un lancement impossible, jamais rejoué. Un blocage
/// ou une panne de réseau reconnus ne le sont pas non plus.
fn read_with_language<T>(
    language: Option<ListLanguage>,
    mut read: impl FnMut(Option<ListLanguage>) -> Result<Result<T, YoutubeError>, YoutubeError>,
) -> Result<T, YoutubeError> {
    match read(language)? {
        Err(refusal)
            if language.is_some()
                && !matches!(
                    refusal.code,
                    YoutubeErrorCode::Blocked | YoutubeErrorCode::Network
                ) =>
        {
            read(None)?
        }
        result => result,
    }
}

#[cfg(test)]
pub fn fetch_list(
    home: &Path,
    output_dir: &Path,
    custom: Option<&str>,
    url: &str,
    page: usize,
    mode: ToolMode,
    emit: &dyn Fn(&str),
) -> Result<YoutubeList, YoutubeError> {
    fetch_list_named(home, output_dir, custom, url, page, mode, emit, None, None)
}

#[allow(clippy::too_many_arguments)]
pub fn fetch_list_named(
    home: &Path,
    output_dir: &Path,
    custom: Option<&str>,
    url: &str,
    page: usize,
    mode: ToolMode,
    emit: &dyn Fn(&str),
    proposed_video_name: Option<&str>,
    language: Option<ListLanguage>,
) -> Result<YoutubeList, YoutubeError> {
    let natural_series_order = is_channel_source(url)?;
    let listing_url = normalize_listing_url(url)?;
    let (start, end_with_sentinel) = page_window(page, LIST_PAGE_SIZE)?;
    let (ytdlp, tools) = Ytdlp::prepare_for(mode, home, custom, emit)?;

    emit(&{
        let _msg_page = (page).to_string();
        user_message::UserMessage::new(codes::YOUTUBE_READING_VIDEOS_PAGE)
            .param("page", user_message::transport_param(_msg_page.clone()))
            .with_detail(format!(
                "Lecture des vidéos — page {_msg_page}…",
                _msg_page = user_message::transport_detail(&_msg_page)
            ))
            .into_transport()
    });
    let output = read_with_language(language.filter(|_| is_list_url(url)), |language| {
        let mut cmd = ytdlp.command();
        cmd.args([
            "-J",
            "--flat-playlist",
            "--playlist-items",
            &format!("{}:{}", start, end_with_sentinel),
        ]);
        if let Some(language) = language {
            cmd.args(["--extractor-args", language.extractor_args()]);
        }
        cmd.arg(&listing_url);
        let output = run_command_with_timeout(
            cmd,
            LIST_TIMEOUT,
            codes::YOUTUBE_READING_SERVICE_LABEL_TRANSPORT,
        )?;
        Ok(if output.status.success() {
            Ok(output)
        } else {
            Err(classify_failure(
                &String::from_utf8_lossy(&output.stderr),
                codes::YOUTUBE_YTDLP_URL_READ_FAILED_TRANSPORT,
            ))
        })
    })?;

    // Une vidéo seule est déjà analysée en entier : son téléchargement pourra
    // réutiliser cette analyse.
    info_cache::store(&info_cache::info_dir(output_dir), &output.stdout);
    let value: Value = serde_json::from_slice(&output.stdout).map_err(|_| {
        user_message::UserMessage::new(codes::YOUTUBE_YTDLP_RESPONSE_JSON_INVALID)
            .with_detail("Réponse yt-dlp illisible (JSON invalide).".to_string())
            .into_transport()
    })?;
    let mut list = parse_list_json_named(value, page, LIST_PAGE_SIZE, proposed_video_name);
    list.tools = tools;
    if natural_series_order {
        reorder_numbered_series(&mut list.videos);
        let first_source_index = page
            .saturating_sub(1)
            .saturating_mul(LIST_PAGE_SIZE)
            .saturating_add(1);
        assign_selection_keys(&mut list.videos, first_source_index);
    }
    if list.videos.is_empty() {
        return Err(
            user_message::UserMessage::new(codes::YOUTUBE_USABLE_VIDEO_MISSING)
                .with_detail("Aucune vidéo exploitable trouvée pour cette URL.".to_string())
                .into_transport()
                .into(),
        );
    }
    Ok(list)
}

/// Résout les formats uniquement pour les vidéos retenues par l'utilisateur.
/// Le listing initial reste ainsi plat et rapide, même pour une grosse chaîne.
/// Plusieurs URL sont traitées par un même processus yt-dlp pour amortir son
/// démarrage, avec des lots bornés pour éviter une ligne de commande excessive.
///
/// Chaque analyse est conservée pour le téléchargement qui suit
/// (`info_cache`). Un blocage de YouTube interrompt l'analyse aussitôt : les
/// lots suivants ne feraient que le prolonger.
pub fn fetch_audio_languages(
    home: &Path,
    output_dir: &Path,
    custom: Option<&str>,
    video_urls: &[String],
    emit: &dyn Fn(&str),
) -> Result<Vec<YoutubeAudioLanguages>, YoutubeError> {
    let mut seen_urls = HashSet::new();
    let mut urls = Vec::new();
    for url in video_urls {
        validate_youtube_url(url)?;
        let trimmed = url.trim();
        if seen_urls.insert(trimmed.to_string()) {
            urls.push(trimmed.to_string());
        }
    }
    if urls.is_empty() {
        return Ok(Vec::new());
    }

    let ytdlp = Ytdlp::prepare(home, custom, emit)?;
    let info_dir = info_cache::info_dir(output_dir);
    let mut resolved = Vec::new();
    let mut last_error = None;
    let mut analyzed = 0;

    for chunk in urls.chunks(AUDIO_LANGUAGE_CHUNK_SIZE) {
        emit(&{
            let _msg_analyzed = (analyzed).to_string();
            let _msg_urls = (urls.len()).to_string();
            user_message::UserMessage::new(codes::YOUTUBE_ANALYZING_AUDIO_TRACKS)
                .param(
                    "analyzed",
                    user_message::transport_param(_msg_analyzed.clone()),
                )
                .param("urls", user_message::transport_param(_msg_urls.clone()))
                .with_detail(format!(
                    "Analyse des pistes audio ({_msg_analyzed}/{_msg_urls})…",
                    _msg_analyzed = user_message::transport_detail(&_msg_analyzed),
                    _msg_urls = user_message::transport_detail(&_msg_urls)
                ))
                .into_transport()
        });
        pace_analysis();
        let mut cmd = ytdlp.command();
        cmd.args([
            "--dump-json",
            "--no-playlist",
            "--ignore-errors",
            "--sleep-requests",
            SLEEP_REQUESTS,
            "--",
        ]);
        cmd.args(chunk);
        analyzed += chunk.len();

        match run_command_with_timeout(
            cmd,
            AUDIO_LANGUAGE_TIMEOUT,
            codes::YOUTUBE_AUDIO_ANALYSIS_LABEL_TRANSPORT,
        ) {
            Ok(output) => {
                for line in output.stdout.split(|byte| *byte == b'\n') {
                    info_cache::store(&info_dir, line);
                }
                let mut parsed = parse_audio_language_lines(&output.stdout);
                if !output.status.success() {
                    let failure = classify_failure(
                        &String::from_utf8_lossy(&output.stderr),
                        codes::YOUTUBE_AUDIO_TRACK_ANALYSIS_IMPOSSIBLE_TRANSPORT,
                    );
                    if failure.is_blocked() {
                        return Err(failure);
                    }
                    if parsed.is_empty() {
                        last_error = Some(failure);
                    }
                }
                resolved.append(&mut parsed);
            }
            Err(error) => last_error = Some(error.into()),
        }
    }

    if resolved.is_empty() {
        if let Some(error) = last_error {
            return Err(error);
        }
    }
    Ok(resolved)
}

pub(super) fn parse_audio_language_lines(output: &[u8]) -> Vec<YoutubeAudioLanguages> {
    output
        .split(|byte| *byte == b'\n')
        .filter_map(|line| serde_json::from_slice::<Value>(line).ok())
        .filter_map(|value| {
            let id = value.get("id").and_then(Value::as_str)?.to_string();
            Some(YoutubeAudioLanguages {
                id,
                languages: audio_language_codes(&value),
                chapters: super::chapters::parse(&value),
            })
        })
        .collect()
}

/// Une playlist explicite porte un ordre éditorial que Story Studio ne doit pas
/// modifier. Une chaîne, en revanche, est listée via ses uploads : YouTube peut
/// y publier les parties d'une même histoire dans un ordre différent de leur
/// numérotation, auquel cas une correction locale est utile.
pub(super) fn is_channel_source(url: &str) -> Result<bool, String> {
    validate_youtube_url(url)?;
    let parsed = reqwest::Url::parse(url.trim()).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::YOUTUBE_INVALID_URL)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "URL invalide : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let path = parsed.path().trim_end_matches('/');
    let has_playlist = parsed
        .query_pairs()
        .any(|(key, value)| key == "list" && !value.is_empty());
    let is_video = parsed
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("youtu.be"))
        || path == "/watch"
        || path == "/shorts"
        || path.starts_with("/shorts/");
    Ok(!has_playlist && !is_video && path != "/playlist")
}

/// Les URL racine de chaîne sont multi-playlists dans yt-dlp (vidéos, Shorts,
/// directs). Les convertir vers l'onglet Vidéos rend les indices de page
/// continus. Un onglet explicitement fourni par l'utilisateur reste inchangé.
pub(super) fn normalize_listing_url(url: &str) -> Result<String, String> {
    validate_youtube_url(url)?;
    let mut parsed = reqwest::Url::parse(url.trim()).map_err(|e| {
        let _msg_error = (e).to_string();
        user_message::UserMessage::new(codes::YOUTUBE_INVALID_URL)
            .param("error", user_message::transport_param(_msg_error.clone()))
            .with_detail(format!(
                "URL invalide : {_msg_error}",
                _msg_error = user_message::transport_detail(&_msg_error)
            ))
            .into_transport()
    })?;
    let segments: Vec<_> = parsed
        .path_segments()
        .map(|parts| parts.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();

    // Les chaînes identifiées par UC ont une playlist d'uploads canonique UU.
    // Elle reste disponible pour les chaînes « Topic », qui n'ont pas toujours
    // d'onglet /videos, et fournit une liste plate adaptée à la pagination.
    let channel_id = match segments.as_slice() {
        ["channel", id] | ["channel", id, "featured"] if id.starts_with("UC") => {
            Some((*id).to_string())
        }
        _ => None,
    };
    if let Some(channel_id) = channel_id {
        let uploads_id = format!("UU{}", &channel_id[2..]);
        parsed.set_path("/playlist");
        parsed
            .query_pairs_mut()
            .clear()
            .append_pair("list", &uploads_id);
        parsed.set_fragment(None);
        return Ok(parsed.to_string());
    }

    let is_handle_root = matches!(segments.as_slice(), [handle] if handle.starts_with('@'));
    let is_youtube_host = matches!(
        parsed.host_str(),
        Some("youtube.com" | "www.youtube.com" | "m.youtube.com" | "music.youtube.com")
    );
    let is_custom_root =
        is_youtube_host && matches!(segments.as_slice(), [name] if is_custom_channel_name(name));
    let is_legacy_root = matches!(
        segments.as_slice(),
        [kind, _] if matches!(*kind, "channel" | "c" | "user")
    );
    let is_featured_tab = matches!(
        segments.as_slice(),
        [handle, "featured"] if handle.starts_with('@')
    ) || matches!(
        segments.as_slice(),
        [kind, _, "featured"] if matches!(*kind, "channel" | "c" | "user")
    ) || (is_youtube_host
        && matches!(
            segments.as_slice(),
            [name, "featured"] if is_custom_channel_name(name)
        ));

    if is_handle_root || is_custom_root || is_legacy_root || is_featured_tab {
        let base_segments = if is_featured_tab {
            &segments[..segments.len() - 1]
        } else {
            &segments[..]
        };
        parsed.set_path(&format!("/{}/videos", base_segments.join("/")));
        parsed.set_query(None);
        parsed.set_fragment(None);
    }

    Ok(parsed.to_string().trim_end_matches('/').to_string())
}

#[cfg(test)]
mod subscription_url_tests {
    #[test]
    fn shared_subscription_url_examples() {
        let examples: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../scripts/fixtures/youtubeSubscriptionUrls.json"
        ))
        .unwrap();
        for example in examples.as_array().unwrap() {
            let url = example["url"].as_str().unwrap();
            assert_eq!(
                super::normalize_listing_url(url).unwrap(),
                example["listingUrl"].as_str().unwrap(),
                "{url}"
            );
        }
    }
}

/// Renvoie la plage inclusive comprise par yt-dlp. La borne haute inclut une
/// entrée sentinelle, retirée du résultat, afin de calculer `has_next` sans
/// connaître la taille totale de la source.
pub(super) fn page_window(page: usize, page_size: usize) -> Result<(usize, usize), String> {
    if page == 0 || page_size == 0 {
        return Err(
            user_message::UserMessage::new(codes::YOUTUBE_REQUESTED_YOUTUBE_PAGE_INVALID)
                .with_detail("La page YouTube demandée est invalide.".to_string())
                .into_transport(),
        );
    }
    let start = page
        .checked_sub(1)
        .and_then(|index| index.checked_mul(page_size))
        .and_then(|offset| offset.checked_add(1))
        .ok_or_else(|| {
            user_message::UserMessage::new(codes::YOUTUBE_REQUESTED_PAGE_LIMIT)
                .with_detail("La page YouTube demandée est trop éloignée.".to_string())
                .into_transport()
        })?;
    let end_with_sentinel = start.checked_add(page_size).ok_or_else(|| {
        user_message::UserMessage::new(codes::YOUTUBE_REQUESTED_PAGE_LIMIT)
            .with_detail("La page YouTube demandée est trop éloignée.".to_string())
            .into_transport()
    })?;
    Ok((start, end_with_sentinel))
}

/// Convertit la sortie JSON yt-dlp en `YoutubeList` (pur, sans réseau). Gère la
/// vidéo seule, la playlist et la chaîne (playlists imbriquées aplaties).
#[cfg(test)]
pub(super) fn parse_list_json(value: Value, page: usize, page_size: usize) -> YoutubeList {
    parse_list_json_named(value, page, page_size, None)
}

fn parse_list_json_named(
    value: Value,
    page: usize,
    page_size: usize,
    proposed_video_name: Option<&str>,
) -> YoutubeList {
    let title = channel_tab_title(&value).or_else(|| {
        value
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    let image_url = pick_image(&value, value.get("id").and_then(Value::as_str));

    let mut videos = Vec::new();
    let collect_limit = page_size.saturating_add(1);
    if value.get("entries").is_some() {
        collect_entries(&value, collect_limit, &mut videos, proposed_video_name);
    } else if let Some(video) = build_video(&value, proposed_video_name) {
        videos.push(video);
    }

    let has_next = videos.len() > page_size;
    if has_next {
        videos.truncate(page_size);
    }
    let first_source_index = page
        .saturating_sub(1)
        .saturating_mul(page_size)
        .saturating_add(1);
    assign_selection_keys(&mut videos, first_source_index);
    let title = title
        .or_else(|| videos.first().map(|v| v.title.clone()))
        .unwrap_or_else(|| "YouTube".to_string());

    YoutubeList {
        title,
        image_url,
        videos,
        page,
        page_size,
        has_next,
        tools: None,
    }
}

fn channel_tab_title(value: &Value) -> Option<String> {
    let webpage_url = value.get("webpage_url").and_then(Value::as_str)?;
    let path = reqwest::Url::parse(webpage_url).ok()?.path().to_string();
    let is_media_tab = ["/videos", "/shorts", "/streams"]
        .iter()
        .any(|suffix| path.ends_with(suffix));
    is_media_tab
        .then(|| value.get("channel").and_then(Value::as_str))
        .flatten()
        .filter(|title| !title.is_empty())
        .map(str::to_string)
}

/// Parcourt `entries`, aplatit les playlists imbriquées et s'arrête à la borne
/// de la page courante (sentinelle comprise).
fn collect_entries(
    node: &Value,
    limit: usize,
    out: &mut Vec<YoutubeVideo>,
    proposed_video_name: Option<&str>,
) {
    let Some(entries) = node.get("entries").and_then(Value::as_array) else {
        return;
    };
    for entry in entries {
        if out.len() >= limit {
            return;
        }
        if entry.get("entries").is_some() {
            collect_entries(entry, limit, out, proposed_video_name);
        } else if let Some(video) = build_video(entry, proposed_video_name) {
            out.push(video);
        }
    }
}

fn build_video(entry: &Value, proposed_video_name: Option<&str>) -> Option<YoutubeVideo> {
    let id = entry.get("id").and_then(Value::as_str);
    let audio_url = watch_url(entry, id)?;
    let title = entry
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| proposed_video_name.unwrap_or("Vidéo").to_string());
    let audio_languages_resolved = entry.get("formats").and_then(Value::as_array).is_some();
    Some(YoutubeVideo {
        id: id.unwrap_or("").to_string(),
        selection_key: String::new(),
        source_index: 0,
        title,
        audio_url,
        duration: format_duration(entry.get("duration").and_then(Value::as_f64)),
        image_url: pick_image(entry, id),
        chapters: super::chapters::parse(entry),
        audio_languages: audio_language_codes(entry),
        audio_languages_resolved,
    })
}

fn audio_language_codes(entry: &Value) -> Vec<String> {
    let mut seen = HashSet::new();
    entry
        .get("formats")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|format| {
            format.get("vcodec").and_then(Value::as_str) == Some("none")
                && format
                    .get("acodec")
                    .and_then(Value::as_str)
                    .is_some_and(|codec| codec != "none")
        })
        .filter_map(|format| format.get("language").and_then(Value::as_str))
        .map(str::trim)
        .filter(|language| !language.is_empty())
        .filter(|language| seen.insert((*language).to_string()))
        .map(str::to_string)
        .collect()
}

fn assign_selection_keys(videos: &mut [YoutubeVideo], first_source_index: usize) {
    for (index, video) in videos.iter_mut().enumerate() {
        let source_index = first_source_index.saturating_add(index);
        video.source_index = source_index;
        video.selection_key = if video.id.is_empty() {
            format!("video-{}", source_index)
        } else {
            format!("{}#{}", video.id, source_index)
        };
    }
}

fn numbered_series_part(title: &str) -> Option<(String, u64)> {
    let trimmed = title.trim();
    let digit_start = trimmed
        .char_indices()
        .rev()
        .take_while(|(_, ch)| ch.is_ascii_digit())
        .last()
        .map(|(index, _)| index)?;
    if digit_start == trimmed.len() {
        return None;
    }
    let part_number = trimmed[digit_start..].parse().ok()?;
    let mut prefix = trimmed[..digit_start].trim_end();
    for marker in ["n°", "nº", "no", "#"] {
        if prefix.to_ascii_lowercase().ends_with(marker) {
            prefix = prefix[..prefix.len() - marker.len()].trim_end();
            break;
        }
    }

    let lower = prefix.to_ascii_lowercase();
    let marker = ["partie", "part", "pt.", "pt"]
        .into_iter()
        .find(|marker| lower.ends_with(marker))?;
    let marker_start = prefix.len().checked_sub(marker.len())?;
    if marker_start > 0
        && prefix[..marker_start]
            .chars()
            .next_back()
            .is_some_and(|ch| ch.is_alphanumeric())
    {
        return None;
    }
    let base = prefix[..marker_start]
        .trim_end_matches(|ch: char| {
            ch.is_whitespace() || matches!(ch, '-' | '_' | '.' | '–' | '—')
        })
        .trim();
    if base.is_empty() {
        return None;
    }
    let key = base
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    Some((key, part_number))
}

/// Réordonne uniquement les emplacements déjà occupés par une même série.
/// Les vidéos sans numéro et les différentes histoires gardent donc exactement
/// leur position relative dans la liste d'uploads.
pub(super) fn reorder_numbered_series(videos: &mut [YoutubeVideo]) {
    let mut positions_by_series: HashMap<String, Vec<usize>> = HashMap::new();
    for (index, video) in videos.iter().enumerate() {
        if let Some((series, _)) = numbered_series_part(&video.title) {
            positions_by_series.entry(series).or_default().push(index);
        }
    }

    for positions in positions_by_series
        .values()
        .filter(|positions| positions.len() > 1)
    {
        let mut ordered: Vec<_> = positions
            .iter()
            .map(|index| videos[*index].clone())
            .collect();
        ordered.sort_by_key(|video| {
            numbered_series_part(&video.title)
                .map(|(_, part)| part)
                .unwrap_or(u64::MAX)
        });
        for (position, video) in positions.iter().zip(ordered) {
            videos[*position] = video;
        }
    }
}

/// URL de visionnage : reconstruite d'abord depuis l'identifiant (le champ `url`
/// de yt-dlp est l'URL du flux pour une vidéo seule). Sans identifiant, repli sur
/// `webpage_url` puis `url`, uniquement s'ils passent la validation d'hôte YouTube.
fn watch_url(entry: &Value, id: Option<&str>) -> Option<String> {
    if let Some(id) = id.filter(|s| !s.is_empty()) {
        return Some(format!("https://www.youtube.com/watch?v={}", id));
    }
    ["webpage_url", "url"]
        .into_iter()
        .filter_map(|key| entry.get(key).and_then(Value::as_str))
        .find(|u| validate_youtube_url(u).is_ok())
        .map(str::to_string)
}

/// Miniature : champ `thumbnail`, sinon dernière de `thumbnails`, sinon miniature
/// canonique reconstruite depuis l'identifiant.
fn pick_image(node: &Value, id: Option<&str>) -> Option<String> {
    if let Some(thumb) = node.get("thumbnail").and_then(Value::as_str) {
        if !thumb.is_empty() {
            return Some(thumb.to_string());
        }
    }
    if let Some(url) = node
        .get("thumbnails")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .rev()
                .find_map(|t| t.get("url").and_then(Value::as_str))
        })
    {
        return Some(url.to_string());
    }
    id.filter(|s| !s.is_empty())
        .map(|id| format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", id))
}

/// Secondes → `M:SS` (ou `H:MM:SS`). `None`/0 → `None`.
pub(super) fn format_duration(seconds: Option<f64>) -> Option<String> {
    let total = seconds.filter(|s| *s >= 1.0)? as u64;
    let (h, m, s) = (total / 3600, (total % 3600) / 60, total % 60);
    if h > 0 {
        Some(format!("{}:{:02}:{:02}", h, m, s))
    } else {
        Some(format!("{}:{:02}", m, s))
    }
}

#[cfg(test)]
mod proposed_names_tests {
    #[test]
    fn proposed_video_names_do_not_replace_authored_titles_or_reorder_videos() {
        let input = serde_json::json!({"title":"Auteur", "entries":[
            {"id":"first"}, {"id":"second", "title":"Titre auteur"},
            {"entries":[{"id":"third", "title":""}]}
        ]});
        let original = super::parse_list_json(input.clone(), 1, 400);
        assert_eq!(original.videos[0].title, "Vidéo");
        let named = super::parse_list_json_named(input, 1, 400, Some("Video"));
        assert_eq!(named.title, "Auteur");
        assert_eq!(named.videos[0].title, "Video");
        assert_eq!(named.videos[1].title, "Titre auteur");
        assert_eq!(named.videos[2].title, "Video");
        assert_eq!(
            named.videos.iter().map(|v| &v.id).collect::<Vec<_>>(),
            original.videos.iter().map(|v| &v.id).collect::<Vec<_>>()
        );
        assert_eq!(named.videos[0].audio_url, original.videos[0].audio_url);
    }

    #[test]
    fn watch_url_rebuilds_from_id_for_single_video_with_stream_url() {
        let entry = serde_json::json!({
            "id": "abc123",
            "url": "https://rr1---sn-xyz.googlevideo.com/videoplayback?expire=1",
            "webpage_url": "https://www.youtube.com/watch?v=abc123"
        });
        assert_eq!(
            super::watch_url(&entry, Some("abc123")).as_deref(),
            Some("https://www.youtube.com/watch?v=abc123")
        );
    }

    #[test]
    fn watch_url_flat_playlist_entry_uses_id() {
        let entry = serde_json::json!({
            "id": "abc123",
            "url": "https://www.youtube.com/watch?v=abc123"
        });
        assert_eq!(
            super::watch_url(&entry, Some("abc123")).as_deref(),
            Some("https://www.youtube.com/watch?v=abc123")
        );
    }

    #[test]
    fn watch_url_without_id_falls_back_to_valid_youtube_page_only() {
        let page = serde_json::json!({
            "webpage_url": "https://www.youtube.com/watch?v=zzz",
            "url": "https://rr1---sn-xyz.googlevideo.com/videoplayback?x=1"
        });
        assert_eq!(
            super::watch_url(&page, None).as_deref(),
            Some("https://www.youtube.com/watch?v=zzz")
        );
        assert_eq!(
            super::watch_url(&page, Some("")).as_deref(),
            Some("https://www.youtube.com/watch?v=zzz")
        );
        let stream_only = serde_json::json!({
            "url": "https://rr1---sn-xyz.googlevideo.com/videoplayback?x=1",
            "webpage_url": "https://example.com/v"
        });
        assert_eq!(super::watch_url(&stream_only, None), None);
    }
}

#[cfg(test)]
mod list_language_tests {
    use super::{is_list_url, read_with_language, ListLanguage, YoutubeError, YoutubeErrorCode};

    #[test]
    fn list_language_is_a_closed_list() {
        for (code, args) in [
            ("fr", "youtube:lang=fr"),
            ("en", "youtube:lang=en"),
            ("it", "youtube:lang=it"),
        ] {
            assert_eq!(
                ListLanguage::from_code(code).unwrap().extractor_args(),
                args
            );
        }
        for code in ["", "FR", "pseudo", "de", "fr;player_client=web"] {
            assert_eq!(ListLanguage::from_code(code), None, "{code}");
        }
    }

    #[test]
    fn only_channels_and_playlists_are_read_in_a_language() {
        let examples: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../../scripts/fixtures/youtubeSubscriptionUrls.json"
        ))
        .unwrap();
        for example in examples {
            let url = example["url"].as_str().unwrap();
            assert_eq!(is_list_url(url), !example["kind"].is_null(), "{url}");
        }
        for url in [
            "https://www.youtube.com/watch?v=abc&list=PL1",
            "https://youtu.be/abc?list=PL1",
            "https://www.youtube.com/playlist?list=PL1",
            "https://www.youtube.com/@chaine/playlists",
        ] {
            assert!(is_list_url(url), "{url}");
        }
        for url in [
            "https://www.youtube.com/watch?v=abc",
            "https://www.youtube.com/watch?v=abc&list=",
            "https://youtu.be/abc",
            "https://www.youtube.com/shorts/abc",
            "https://www.youtube.com/live/abc",
            "https://www.youtube.com/@chaine/live",
            "https://www.youtube-nocookie.com/embed/abc",
            "pas une adresse",
        ] {
            assert!(!is_list_url(url), "{url}");
        }
    }

    #[test]
    fn a_refused_language_is_retried_once_without_it() {
        let fr = Some(ListLanguage::French);
        let refusal = |code| YoutubeError::new(code, "refus");
        let read = |language, answers: Vec<Result<Result<u8, YoutubeError>, YoutubeError>>| {
            let mut asked = Vec::new();
            let mut answers = answers.into_iter();
            let result = read_with_language(language, |language| {
                asked.push(language);
                answers.next().expect("aucune lecture de trop")
            });
            (result.map_err(|error| error.code), asked)
        };
        use YoutubeErrorCode::{Blocked, Network, Other, Private};

        assert_eq!(read(fr, vec![Ok(Ok(1))]), (Ok(1), vec![fr]));
        assert_eq!(
            read(fr, vec![Ok(Err(refusal(Other))), Ok(Ok(2))]),
            (Ok(2), vec![fr, None])
        );
        // La cause rapportée est celle de la lecture ordinaire.
        assert_eq!(
            read(fr, vec![Ok(Err(refusal(Other))), Ok(Err(refusal(Private)))]),
            (Err(Private), vec![fr, None])
        );
        for code in [Blocked, Network] {
            assert_eq!(
                read(fr, vec![Ok(Err(refusal(code)))]),
                (Err(code), vec![fr])
            );
        }
        // Dépassement de délai : jamais rejoué.
        assert_eq!(read(fr, vec![Err(refusal(Other))]), (Err(Other), vec![fr]));
        assert_eq!(
            read(None, vec![Ok(Err(refusal(Other)))]),
            (Err(Other), vec![None])
        );
    }
}
