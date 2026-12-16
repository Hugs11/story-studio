//! Adaptateurs de routes : chacun appelle le point d'entrée le plus haut
//! atteignable en test et rend des enregistrements canoniques.

mod analysis;
mod catalogue;
pub(super) mod checker;
mod generate;
mod graph;
mod level;
pub(super) mod projects;
mod send_project;

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::{json, Value};

use super::config::{Config, Setting};
use super::inputs::{Input, Kind};
use super::record::{Record, Scrubber};

pub(crate) const ROUTES: [&str; 8] = [
    "menus",
    "simple",
    "graphe",
    "agregat",
    "envoi-catalogue",
    "envoi-projet",
    "pastille",
    "verificateur",
];

thread_local! {
    static PRODUCTION: std::cell::Cell<std::time::Duration> =
        const { std::cell::Cell::new(std::time::Duration::ZERO) };
}

/// Chronomètre l'appel de production seul : les entrées dérivées, le son de
/// remplissage, l'image et les empreintes des membres restent hors du temps rendu
/// par `take_production_time`.
pub(crate) fn timed<T>(work: impl FnOnce() -> T) -> T {
    let started = std::time::Instant::now();
    let out = work();
    PRODUCTION.with(|total| total.set(total.get() + started.elapsed()));
    out
}

/// Le temps cumulé des appels de production depuis le dernier relevé.
pub(crate) fn take_production_time() -> std::time::Duration {
    PRODUCTION.with(|total| total.replace(std::time::Duration::ZERO))
}

pub(crate) struct Session {
    pub(crate) ffmpeg: PathBuf,
    /// Un contexte d'analyse par processus, réutilisé d'une passe à l'autre
    /// comme le fait l'application : « chaud » mesure le vrai second passage.
    /// Les routes `analyse*` gardent leur contexte neuf par appel.
    pub(crate) analysis: crate::support::audio_norm::analysis::AnalysisContext,
    pub(crate) scrub: Scrubber,
    pub(crate) work: PathBuf,
    pub(crate) config: Config,
    counter: AtomicUsize,
}

impl Session {
    pub(crate) fn new(config: Config, ffmpeg: PathBuf) -> Result<Session, String> {
        std::fs::create_dir_all(&config.work).map_err(|e| e.to_string())?;
        let mut scrub = Scrubber::new()
            .root(&config.work, "<WORK>")
            .root(&config.witnesses, "<WITNESS>")
            .root(&std::env::temp_dir(), "<TMP>");
        if let Some(corpus) = &config.corpus {
            scrub = scrub.root(corpus, "<CORPUS>");
        }
        for (_, file) in config.projects.iter().chain(config.packs.iter()) {
            if let Some(parent) = file.parent() {
                scrub = scrub.root(parent, "<INPUTS>");
            }
        }
        let work = config.work.clone();
        Ok(Session {
            analysis: crate::support::audio_norm::analysis::AnalysisContext::new(ffmpeg.clone()),
            ffmpeg,
            scrub,
            work,
            config,
            counter: AtomicUsize::new(0),
        })
    }

    /// Dossier de travail neuf, supprimé à la fin.
    pub(crate) fn scratch(&self) -> Scratch {
        let index = self.counter.fetch_add(1, Ordering::Relaxed);
        let path = self.work.join(format!("run-{index}"));
        // Le reste d'une séance interrompue ne doit pas entrer dans la suivante.
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("dossier de travail");
        Scratch(path)
    }
}

pub(crate) struct Scratch(pub(crate) PathBuf);

impl Scratch {
    pub(crate) fn dir(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        std::fs::create_dir_all(&path).expect("sous-dossier de travail");
        path
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Les réglages à capturer pour une route et une entrée.
pub(crate) fn settings_for(config: &Config, route: &str, input: &Input) -> Vec<Setting> {
    let processing = matches!(route, "menus" | "simple" | "graphe" | "agregat");
    if !processing {
        return vec![Setting::DEFAULT];
    }
    let wide = config.all_settings && (input.family == "temoin" || input.wide);
    if wide {
        super::config::all_settings()
    } else {
        vec![Setting::DEFAULT]
    }
}

/// Les entrées auxquelles une route s'applique.
pub(crate) fn applies(route: &str, input: &Input) -> bool {
    match (route, input.kind) {
        ("menus" | "simple", Kind::Sound | Kind::Project) => true,
        ("graphe" | "agregat" | "pastille", Kind::Sound) => input.second.is_none(),
        ("envoi-catalogue", Kind::Sound | Kind::Pack) => input.second.is_none(),
        ("envoi-projet", Kind::Sound | Kind::Project) => input.second.is_none(),
        ("verificateur", Kind::Sound | Kind::Pack) => input.second.is_none(),
        _ => false,
    }
}

pub(crate) fn capture(
    session: &Session,
    route: &str,
    input: &Input,
    setting: Setting,
) -> Vec<Record> {
    match route {
        "menus" => generate::menus(session, input, setting, "pack"),
        "simple" => generate::menus(session, input, setting, "simple"),
        "agregat" => generate::aggregate(session, input, setting),
        "graphe" => graph::run(session, input, setting),
        "envoi-catalogue" => catalogue::run(session, input, setting),
        "envoi-projet" => send_project::run(session, input, setting),
        "pastille" => level::run(session, input, setting),
        "verificateur" => checker::run(session, input, setting),
        route if analysis::BENCH_ROUTES.contains(&route) => {
            analysis::run(session, input, setting, route)
        }
        _ => Vec::new(),
    }
}

pub(super) fn record_for(input: &Input, route: &str, setting: Setting, role: &str) -> Record {
    Record::new(&input.id, &input.family, route, &setting.name(), role)
}

/// Le refus d'une étape préalable dont dépend la route (pack intérieur refusé).
pub(super) fn precondition_refused(route: &str, step: &str) -> Value {
    json!({"code": "ORACLE_PRECONDITION_REFUSED", "params": {"route": route, "step": step}})
}

/// Enregistrement d'une étape préalable du harnais qui n'a pas pu se faire : jamais un
/// silence. Le pilote le compte comme un échec du harnais, pas comme un refus du produit.
pub(super) fn precondition_record(
    input: &Input,
    route: &str,
    setting: Setting,
    role: &str,
    step: &str,
) -> Record {
    let mut record = record_for(input, route, setting, role);
    record.refusal = Some(precondition_refused(route, step));
    record
}

/// Drapeau d'annulation et repère de progression partagés par les routes
/// annulables : la capture ordinaire ne les touche pas (jamais annulée), le banc
/// d'annulation les pose.
pub(crate) mod cancellation {
    use std::sync::atomic::{AtomicBool, Ordering};

    static REQUESTED: AtomicBool = AtomicBool::new(false);
    static PROGRESS: AtomicBool = AtomicBool::new(false);

    pub(crate) fn reset() {
        REQUESTED.store(false, Ordering::SeqCst);
        PROGRESS.store(false, Ordering::SeqCst);
    }

    pub(crate) fn request() {
        REQUESTED.store(true, Ordering::SeqCst);
    }

    /// Libère le veilleur d'un banc dont la charge s'est terminée sans progrès.
    pub(crate) fn release() {
        PROGRESS.store(true, Ordering::SeqCst);
    }

    pub(crate) fn progress_seen() -> bool {
        PROGRESS.load(Ordering::SeqCst)
    }

    pub(crate) fn requested() -> bool {
        REQUESTED.load(Ordering::SeqCst)
    }

    pub(crate) fn emit(_message: &str) {
        PROGRESS.store(true, Ordering::SeqCst);
    }

    pub(crate) fn flag() -> &'static AtomicBool {
        &REQUESTED
    }
}
