//! Accès de test aux chemins d'envoi de la Conteuse, pour l'oracle des sons :
//! il appelle les fonctions réelles sur un ZIP ou sur un projet enregistré,
//! sans rien modifier du comportement de production.
use super::*;
use crate::services::catalogue::open::target::{current_token, Observed};
use crate::services::catalogue::store::Store;
use crate::support::audio_norm::analysis::{AnalysisContext, SoundAnalysisState};

/// Écrit le dossier en clair d'un pack ZIP, comme l'envoi d'un pack du catalogue.
pub(crate) fn send_zip(
    zip: &Path,
    output: &Path,
    cache: &Path,
    cancel: &AtomicBool,
    analysis: &AnalysisContext,
) -> Result<PlainStory> {
    let token = current_token(zip, std::time::Duration::from_secs(5))
        .ok_or_else(|| failure("jeton de contenu illisible"))?;
    let target = Target {
        path: zip.to_owned(),
        observation: Some(Observed {
            format: "zip".into(),
            state: "available".into(),
            token,
            raw: serde_json::json!({"chain": []}),
        }),
    };
    write_catalogue_pack_in(&target, None, output, cache, cancel, analysis)
}

/// Une séance d'envoi de projet : l'application factice (contexte d'analyse de la séance du
/// harnais : « chaud » mesure le vrai second passage), le catalogue et la cible du projet.
fn with_project<T>(
    project: &Path,
    work: &Path,
    analysis: &AnalysisContext,
    f: impl FnOnce(&tauri::AppHandle<tauri::test::MockRuntime>, &Store, &mut Target) -> Result<T>,
) -> Result<T> {
    let catalogue = crate::services::catalogue::CatalogueState::default();
    let store = catalogue.store(&work.join("data"), &work.join("cache"))?;
    let app = tauri::test::mock_builder()
        .manage(catalogue)
        .manage(SoundAnalysisState::with_context(analysis.clone()))
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .map_err(failure)?;
    let token = current_token(project, std::time::Duration::from_secs(5))
        .ok_or_else(|| failure("jeton de projet illisible"))?;
    let mut target = Target {
        path: project.to_owned(),
        observation: Some(Observed {
            format: "project".into(),
            state: "available".into(),
            token,
            raw: serde_json::Value::Null,
        }),
    };
    f(app.handle(), &store, &mut target)
}

/// Génère le pack d'un projet enregistré (`.mbah`), comme l'envoi d'un projet :
/// admission de l'identité, résolution des médias, réglages stockés, puis le
/// générateur du mode du projet. Rend le chemin du ZIP produit dans `out` et les sons que
/// l'exécuteur de la génération a écrits.
/// `work` reçoit la base et le cache du catalogue de la séance.
pub(crate) fn generate_project_file(
    project: &Path,
    work: &Path,
    out: &Path,
    cancel: &AtomicBool,
    analysis: &AnalysisContext,
) -> Result<(PathBuf, crate::native_pack::ExecutorOutputs)> {
    with_project(project, work, analysis, |app, store, target| {
        send::generate_project(
            app,
            store,
            target,
            out,
            cancel,
            send::AudioEdgeSilenceDefaults::default(),
        )
        .map(|generated| (generated.zip, generated.outputs))
    })
}

/// L'envoi d'un projet enregistré, par la fonction même que l'application emprunte
/// (`send::project_plain_story`) : génération, relecture de l'archive, écriture du dossier en
/// clair dans `plain_dir`. `scratch` reçoit l'archive générée et les médias extraits.
pub(crate) fn send_project_file(
    project: &Path,
    work: &Path,
    scratch: &Path,
    plain_dir: &Path,
    cache: &Path,
    cancel: &AtomicBool,
    analysis: &AnalysisContext,
) -> Result<PlainStory> {
    with_project(project, work, analysis, |app, store, target| {
        send::project_plain_story(
            app,
            store,
            target,
            scratch,
            plain_dir,
            cache,
            cancel,
            send::AudioEdgeSilenceDefaults::default(),
            &mut |_| {},
        )
    })
}

/// Le même envoi **sans confiance** : l'archive est relue comme un pack quelconque
/// (`ExecutorOutputs::none()`). Sert de témoin aux comparaisons d'octets et de lancements.
pub(crate) fn send_project_file_without_trust(
    project: &Path,
    work: &Path,
    scratch: &Path,
    plain_dir: &Path,
    cache: &Path,
    cancel: &AtomicBool,
    analysis: &AnalysisContext,
) -> Result<PlainStory> {
    with_project(project, work, analysis, |app, store, target| {
        let generated = send::generate_project(
            app,
            store,
            target,
            scratch,
            cancel,
            send::AudioEdgeSilenceDefaults::default(),
        )?;
        send::read_back_project(
            app,
            store,
            &generated.zip,
            &crate::native_pack::ExecutorOutputs::none(),
            scratch,
            plain_dir,
            cache,
            cancel,
            &mut |_| {},
        )
    })
}
