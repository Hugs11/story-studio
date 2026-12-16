//! Oracle des sons : enregistre, pour chaque son et chaque consommateur, ce que
//! l'application produit aujourd'hui (octets des membres audio, avis, refus,
//! mesures), pour qu'un changement de moteur se juge sur preuve.
//!
//! Tout ce module est compilé en test seulement. Il n'ajoute aucun crochet au
//! code de production : il appelle les points d'entrée existants et lit leurs
//! sorties. Les entrées longues (capture complète, bancs) sont des tests
//! `#[ignore]` lancés par le pilote `bench/sound-oracle/run.mjs` ; les tests non
//! ignorés restent rapides et tournent en CI.

mod config;
mod constats;
mod driver;
mod inputs;
mod parity;
mod record;
mod routes;
pub(crate) mod witnesses;
