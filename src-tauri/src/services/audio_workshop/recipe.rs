//! Recette v1 : ce qui permet de rouvrir un son produit par l'atelier.
//! Sérialisée en JSON (camelCase, comme le reste du `.mbah`). Positions, bornes,
//! fondus et `length` sont des trames entières à `timelineRate`.

//!
//! Règle de format : **tout nouveau champ = nouvelle version**. Les champs
//! inconnus sont refusés (`UnknownField`) pour qu'une recette plus récente ne soit
//! jamais relue puis réécrite en silence sans ce qu'on ne connaît pas ; l'appelant
//! garde alors son JSON brut intact.
//!
//! Forme canonique : repères strictement croissants (les gestes fusionnent les
//! repères confondus), toute source est utilisée par au moins un bloc (les gestes
//! élaguent), l'ordre des pistes est celui du tableau. La limite du nombre de
//! pistes est une règle d'interface, pas du modèle. `length = 0` est valide ici ;
//! le rendu refusera un produit vide.

use std::collections::{HashMap, HashSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::profile::{render_profile, RENDER_PROFILE_V1};
use super::source::{DecodeProvenance, SourceIdentity};
use super::units::{MAX_JS_SAFE_INTEGER, TIMELINE_RATE};

pub(crate) const RECIPE_VERSION: u32 = 1;
/// Bornes de gain (dB) acceptées pour une piste ou un bloc.
pub(crate) const GAIN_DB_MIN: f64 = -120.0;
pub(crate) const GAIN_DB_MAX: f64 = 24.0;
/// Bornes saines des sources (garde contre des valeurs absurdes, pas une limite produit).
pub(crate) const MAX_NATIVE_RATE: u32 = 768_000;
pub(crate) const MAX_CHANNELS: u16 = 32;

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Recipe {
    pub version: u32,
    pub timeline_rate: u32,
    pub render_profile: String,
    /// Longueur du produit : préserve notamment le silence final d'un extrait.
    pub length: u64,
    #[serde(default)]
    pub sources: Vec<Source>,
    /// Originaux de restauration à conserver avec le produit.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backups: Vec<String>,
    #[serde(default)]
    pub tracks: Vec<Track>,
    /// Repères : positions sur la ligne de temps.
    #[serde(default)]
    pub markers: Vec<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Source {
    pub id: String,
    pub path: String,
    /// Rang parmi les flux AUDIO du fichier (`-map 0:a:N`), pas l'indice absolu
    /// (la vidéo ou la pochette peut être le flux 0).
    #[serde(default)]
    pub stream: u32,
    pub native_rate: u32,
    pub channels: u16,
    /// Nombre de trames réellement décodées avant rééchantillonnage.
    pub native_length: u64,
    /// Longueur de la source en trames de ligne de temps
    /// (`native_to_timeline` des trames natives décodées).
    pub length: u64,
    pub identity: SourceIdentity,
    pub decode: DecodeProvenance,
}

/// Une version future est transportée sans convertir ses nombres, ses chaînes
/// ou ses espaces. Le chemin du produit appartient à la table qui la contient.
#[derive(Debug)]
pub(crate) enum StoredRecipe {
    Editable(Recipe),
    Opaque(Box<RawValue>),
}

#[derive(Deserialize)]
struct RecipeVersion {
    version: Option<u64>,
}

impl StoredRecipe {
    pub(crate) fn read(json: &str) -> Result<Self, RecipeError> {
        let raw: Box<RawValue> =
            serde_json::from_str(json).map_err(|e| RecipeError::Malformed(e.to_string()))?;
        let Ok(RecipeVersion { version: Some(1) }) = serde_json::from_str(raw.get()) else {
            return Ok(Self::Opaque(raw));
        };
        match Recipe::from_json(raw.get()) {
            Ok(recipe) => Ok(Self::Editable(recipe)),
            Err(
                RecipeError::UnknownVersion(_)
                | RecipeError::UnknownField(_)
                | RecipeError::UnknownRenderProfile(_),
            ) => Ok(Self::Opaque(raw)),
            Err(error) => Err(error),
        }
    }

    pub(crate) fn to_json(&self) -> Result<String, RecipeError> {
        match self {
            Self::Editable(recipe) => recipe.to_json(),
            Self::Opaque(raw) => Ok(raw.get().to_owned()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Track {
    pub id: String,
    #[serde(default)]
    pub gain_db: f64,
    /// Icône « suit le temps » (allumée par défaut).
    #[serde(default = "default_true")]
    pub follow_time: bool,
    #[serde(default)]
    pub blocks: Vec<Block>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Block {
    pub id: String,
    pub source_id: String,
    /// Début dans la source, en trames de ligne de temps (inclus).
    #[serde(rename = "in")]
    pub source_in: u64,
    /// Fin dans la source (exclue).
    #[serde(rename = "out")]
    pub source_out: u64,
    /// Position sur la ligne de temps.
    pub at: u64,
    #[serde(default)]
    pub gain_db: f64,
    #[serde(default)]
    pub fade_in: u64,
    #[serde(default)]
    pub fade_out: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fade_in_skip: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fade_out_skip: Option<u64>,
    /// Fondu enchaîné avec le bloc précédent (adjacent), longueur totale centrée
    /// sur `at` : `before = len / 2` à gauche, `after = len − before` à droite.
    /// Puise dans les marges source (avant `in` pour ce bloc, après `out` pour le
    /// précédent). 0 = simple jonction.
    #[serde(default)]
    pub crossfade_in: u64,
}

impl Block {
    // An explicit zero marks a ramp truncated at the opposite edge.
    pub(super) fn covered_in(&self) -> u64 {
        (self.fade_in - self.fade_in_skip.unwrap_or_default()).min(self.duration())
    }

    pub(super) fn covered_out(&self) -> u64 {
        (self.fade_out - self.fade_out_skip.unwrap_or_default()).min(self.duration())
    }

    /// Durée `out − in` ; 0 si le bloc est invalide (`in >= out`).
    pub(crate) fn duration(&self) -> u64 {
        self.source_out.saturating_sub(self.source_in)
    }

    /// Fin d'occupation (exclue) `at + out − in`, `None` en cas de débordement.
    pub(crate) fn end(&self) -> Option<u64> {
        self.at.checked_add(self.duration())
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum RecipeError {
    /// Version absente ou inconnue : la recette n'est pas interprétée, l'appelant
    /// garde son JSON tel quel.
    UnknownVersion(Option<u64>),
    /// JSON illisible ou de forme inattendue.
    Malformed(String),
    UnsupportedTimelineRate(u32),
    UnknownRenderProfile(String),
    /// Valeur au-delà de 2^53 − 1 (non exacte côté JavaScript).
    ValueTooLarge {
        field: String,
    },
    DuplicateId(String),
    UnknownField(String),
    DuplicateSourcePath(String),
    UnusedSource(String),
    MarkersNotIncreasing(usize),
    /// Source plus courte que `out` (ou `out + after` pour un fondu enchaîné).
    BeyondSource(String),
    /// Fondu enchaîné sans bloc précédent adjacent.
    CrossfadeWithoutNeighbour(String),
    /// Marge source insuffisante pour le fondu enchaîné.
    CrossfadeMargin(String),
    /// Le fondu enchaîné cumulé avec un fondu simple ou un autre fondu ne tient pas.
    CrossfadeFit(String),
    UnknownSource {
        block: String,
        source: String,
    },
    InvalidSource {
        id: String,
        reason: &'static str,
    },
    /// `in >= out`.
    EmptyBlock(String),
    BlockOverflow(String),
    Overlap {
        track: String,
        first: String,
        second: String,
    },
    InvalidGain {
        owner: String,
    },
    InvalidFade(String),
    /// Un bloc ou un repère dépasse `length`.
    BeyondLength(String),
}

impl fmt::Display for RecipeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownVersion(Some(v)) => write!(f, "unknown recipe version {v}"),
            Self::UnknownVersion(None) => f.write_str("missing or invalid recipe version"),
            Self::Malformed(e) => write!(f, "malformed recipe: {e}"),
            Self::UnsupportedTimelineRate(r) => write!(f, "unsupported timeline rate {r}"),
            Self::UnknownRenderProfile(p) => write!(f, "unknown render profile {p}"),
            Self::ValueTooLarge { field } => write!(f, "{field} exceeds 2^53 - 1"),
            Self::DuplicateId(id) => write!(f, "duplicate id {id}"),
            Self::UnknownField(e) => write!(f, "unknown field: {e}"),
            Self::DuplicateSourcePath(id) => write!(f, "source {id} duplicates a path and stream"),
            Self::UnusedSource(id) => write!(f, "source {id} is not used by any block"),
            Self::MarkersNotIncreasing(i) => write!(f, "markers[{i}] is not strictly increasing"),
            Self::BeyondSource(id) => write!(f, "block {id} reads beyond its source"),
            Self::CrossfadeWithoutNeighbour(id) => {
                write!(f, "crossfade of block {id} has no adjacent previous block")
            }
            Self::CrossfadeMargin(id) => write!(f, "crossfade of block {id} lacks source margin"),
            Self::CrossfadeFit(id) => write!(f, "crossfade of block {id} does not fit its blocks"),
            Self::UnknownSource { block, source } => {
                write!(f, "block {block} uses unknown source {source}")
            }
            Self::InvalidSource { id, reason } => write!(f, "invalid source {id}: {reason}"),
            Self::EmptyBlock(id) => write!(f, "block {id} has in >= out"),
            Self::BlockOverflow(id) => write!(f, "block {id} overflows the timeline"),
            Self::Overlap {
                track,
                first,
                second,
            } => {
                write!(f, "blocks {first} and {second} overlap on track {track}")
            }
            Self::InvalidGain { owner } => write!(f, "invalid gain on {owner}"),
            Self::InvalidFade(id) => write!(f, "fades of block {id} exceed its duration"),
            Self::BeyondLength(what) => write!(f, "{what} lies beyond the recipe length"),
        }
    }
}

impl std::error::Error for RecipeError {}

impl Recipe {
    /// Recette vide valide : produit de longueur nulle, profil v1.
    pub(crate) fn empty() -> Self {
        Self {
            version: RECIPE_VERSION,
            timeline_rate: TIMELINE_RATE,
            render_profile: RENDER_PROFILE_V1.to_string(),
            length: 0,
            sources: Vec::new(),
            backups: Vec::new(),
            tracks: Vec::new(),
            markers: Vec::new(),
        }
    }

    /// Lit une recette depuis une valeur JSON sans la consommer : une version
    /// inconnue renvoie `UnknownVersion` et la valeur de l'appelant reste intacte.
    /// La recette lue est validée.
    pub(crate) fn from_value(value: &serde_json::Value) -> Result<Self, RecipeError> {
        if !value.is_object() {
            return Err(RecipeError::Malformed("root is not an object".into()));
        }
        let recipe = match value.get("version").and_then(serde_json::Value::as_u64) {
            Some(1) => Self::migrate_v1(value)?,
            other => return Err(RecipeError::UnknownVersion(other)),
        };
        recipe.validate()?;
        Ok(recipe)
    }

    // Une fois v1 publiée, conserver son lecteur. Le prochain format ajoute
    // une étape explicite de v1 vers v2 et un lecteur séparé pour v2.
    fn migrate_v1(value: &serde_json::Value) -> Result<Self, RecipeError> {
        serde_json::from_value(value.clone()).map_err(|e| {
            let msg = e.to_string();
            if msg.starts_with("unknown field") {
                RecipeError::UnknownField(msg)
            } else {
                RecipeError::Malformed(msg)
            }
        })
    }

    pub(crate) fn from_json(json: &str) -> Result<Self, RecipeError> {
        let value: serde_json::Value =
            serde_json::from_str(json).map_err(|e| RecipeError::Malformed(e.to_string()))?;
        Self::from_value(&value)
    }

    /// Sérialise après validation (jamais de valeur inexacte côté JavaScript).
    pub(crate) fn to_json(&self) -> Result<String, RecipeError> {
        self.validate()?;
        serde_json::to_string(self).map_err(|e| RecipeError::Malformed(e.to_string()))
    }

    /// Fin d'occupation maximale des blocs (0 sans bloc). Valide seulement.
    pub(crate) fn content_end(&self) -> u64 {
        self.tracks
            .iter()
            .flat_map(|t| t.blocks.iter())
            .filter_map(Block::end)
            .max()
            .unwrap_or(0)
    }

    pub(crate) fn validate(&self) -> Result<(), RecipeError> {
        if self.version != RECIPE_VERSION {
            return Err(RecipeError::UnknownVersion(Some(u64::from(self.version))));
        }
        if self.timeline_rate != TIMELINE_RATE {
            return Err(RecipeError::UnsupportedTimelineRate(self.timeline_rate));
        }
        if render_profile(&self.render_profile).is_none() {
            return Err(RecipeError::UnknownRenderProfile(
                self.render_profile.clone(),
            ));
        }
        check_safe(self.length, "length")?;

        let mut sources: HashMap<&str, &Source> = HashMap::new();
        let mut paths: HashSet<(&str, u32)> = HashSet::new();
        for s in &self.sources {
            if s.id.is_empty() {
                return Err(RecipeError::InvalidSource {
                    id: s.id.clone(),
                    reason: "empty id",
                });
            }
            if s.path.is_empty() {
                return Err(RecipeError::InvalidSource {
                    id: s.id.clone(),
                    reason: "empty path",
                });
            }
            if s.native_rate == 0 || s.native_rate > MAX_NATIVE_RATE {
                return Err(RecipeError::InvalidSource {
                    id: s.id.clone(),
                    reason: "native rate out of range",
                });
            }
            if s.channels == 0 || s.channels > MAX_CHANNELS {
                return Err(RecipeError::InvalidSource {
                    id: s.id.clone(),
                    reason: "channel count out of range",
                });
            }
            check_safe(s.length, &format!("source {}: length", s.id))?;
            check_safe(s.native_length, &format!("source {}: nativeLength", s.id))?;
            if !s.has_consistent_length()
                || !s.identity.is_valid()
                || !s.decode.is_valid(&self.render_profile, s.length)
            {
                return Err(RecipeError::InvalidSource {
                    id: s.id.clone(),
                    reason: "invalid source length, identity or decode provenance",
                });
            }
            if sources.insert(&s.id, s).is_some() {
                return Err(RecipeError::DuplicateId(s.id.clone()));
            }
            if !paths.insert((s.path.as_str(), s.stream)) {
                return Err(RecipeError::DuplicateSourcePath(s.id.clone()));
            }
        }

        let mut ids: HashSet<&str> = HashSet::new();
        let mut used: HashSet<&str> = HashSet::new();
        for t in &self.tracks {
            if t.id.is_empty() || !ids.insert(&t.id) {
                return Err(RecipeError::DuplicateId(t.id.clone()));
            }
            check_gain(t.gain_db, &t.id)?;
            for b in &t.blocks {
                if b.id.is_empty() || !ids.insert(&b.id) {
                    return Err(RecipeError::DuplicateId(b.id.clone()));
                }
                self.validate_block(b, &sources)?;
                used.insert(b.source_id.as_str());
            }
            // Pas de recouvrement : tri par position, `[at, end)` consécutifs disjoints.
            let mut sorted: Vec<&Block> = t.blocks.iter().collect();
            sorted.sort_by_key(|b| (b.at, b.source_in));
            for pair in sorted.windows(2) {
                let end = pair[0]
                    .end()
                    .ok_or_else(|| RecipeError::BlockOverflow(pair[0].id.clone()))?;
                if end > pair[1].at {
                    return Err(RecipeError::Overlap {
                        track: t.id.clone(),
                        first: pair[0].id.clone(),
                        second: pair[1].id.clone(),
                    });
                }
            }
            validate_crossfades(&sorted, &sources)?;
        }

        if let Some(s) = self.sources.iter().find(|s| !used.contains(s.id.as_str())) {
            return Err(RecipeError::UnusedSource(s.id.clone()));
        }

        for (i, m) in self.markers.iter().enumerate() {
            let name = format!("markers[{i}]");
            check_safe(*m, &name)?;
            if *m > self.length {
                return Err(RecipeError::BeyondLength(name));
            }
            if i > 0 && self.markers[i - 1] >= *m {
                return Err(RecipeError::MarkersNotIncreasing(i));
            }
        }
        Ok(())
    }

    fn validate_block(
        &self,
        b: &Block,
        sources: &HashMap<&str, &Source>,
    ) -> Result<(), RecipeError> {
        for (v, name) in [
            (b.source_in, "in"),
            (b.source_out, "out"),
            (b.at, "at"),
            (b.fade_in, "fadeIn"),
            (b.fade_out, "fadeOut"),
            (b.fade_in_skip.unwrap_or_default(), "fadeInSkip"),
            (b.fade_out_skip.unwrap_or_default(), "fadeOutSkip"),
            (b.crossfade_in, "crossfadeIn"),
        ] {
            check_safe(v, &format!("block {}: {name}", b.id))?;
        }
        let Some(source) = sources.get(b.source_id.as_str()) else {
            return Err(RecipeError::UnknownSource {
                block: b.id.clone(),
                source: b.source_id.clone(),
            });
        };
        if b.source_in >= b.source_out {
            return Err(RecipeError::EmptyBlock(b.id.clone()));
        }
        if b.source_out > source.length {
            return Err(RecipeError::BeyondSource(b.id.clone()));
        }
        let end = b
            .end()
            .ok_or_else(|| RecipeError::BlockOverflow(b.id.clone()))?;
        check_safe(end, &format!("block {}: end", b.id))
            .map_err(|_| RecipeError::BlockOverflow(b.id.clone()))?;
        if end > self.length {
            return Err(RecipeError::BeyondLength(format!("block {}", b.id)));
        }
        check_gain(b.gain_db, &b.id)?;
        let dur = b.duration();
        if b.fade_in_skip
            .map_or(b.fade_in > dur, |skip| skip >= b.fade_in)
            || b.fade_out_skip
                .map_or(b.fade_out > dur, |skip| skip >= b.fade_out)
            || b.covered_in() + b.covered_out() > dur
        {
            return Err(RecipeError::InvalidFade(b.id.clone()));
        }
        Ok(())
    }
}

/// Fondus enchaînés d'une piste (blocs triés par position, sans recouvrement).
fn validate_crossfades(
    sorted: &[&Block],
    sources: &HashMap<&str, &Source>,
) -> Result<(), RecipeError> {
    for (i, b) in sorted.iter().enumerate() {
        let cf = b.crossfade_in;
        if cf > 0 {
            let prev = i
                .checked_sub(1)
                .map(|p| sorted[p])
                .filter(|p| p.end() == Some(b.at))
                .ok_or_else(|| RecipeError::CrossfadeWithoutNeighbour(b.id.clone()))?;
            if prev.fade_out > 0 || b.fade_in > 0 {
                return Err(RecipeError::CrossfadeFit(b.id.clone()));
            }
            let before = cf / 2;
            let after = cf - before;
            let prev_len = sources.get(prev.source_id.as_str()).map_or(0, |s| s.length);
            if before > b.source_in || prev.source_out + after > prev_len {
                return Err(RecipeError::CrossfadeMargin(b.id.clone()));
            }
        }
        // Ce que le bloc consomme de chaque côté : fondu simple ou moitié du fondu enchaîné.
        let left = if cf > 0 { cf - cf / 2 } else { b.covered_in() };
        let right = match sorted.get(i + 1) {
            Some(n) if n.crossfade_in > 0 && b.end() == Some(n.at) => n.crossfade_in / 2,
            _ => b.covered_out(),
        };
        if left + right > b.duration() {
            return Err(RecipeError::CrossfadeFit(b.id.clone()));
        }
    }
    Ok(())
}

fn check_safe(v: u64, field: &str) -> Result<(), RecipeError> {
    if v > MAX_JS_SAFE_INTEGER {
        return Err(RecipeError::ValueTooLarge {
            field: field.to_string(),
        });
    }
    Ok(())
}

fn check_gain(g: f64, owner: &str) -> Result<(), RecipeError> {
    if g.is_finite() && (GAIN_DB_MIN..=GAIN_DB_MAX).contains(&g) {
        Ok(())
    } else {
        Err(RecipeError::InvalidGain {
            owner: owner.to_string(),
        })
    }
}
