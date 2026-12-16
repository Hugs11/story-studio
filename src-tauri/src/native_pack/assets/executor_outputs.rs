//! Les sons que l'exécuteur de **cette génération** vient d'écrire.
//!
//! L'envoi d'un projet relit l'archive qu'il vient de produire comme un pack quelconque. Pour
//! un son que l'exécuteur a lui-même écrit (MP3 mono 44,1 kHz encodé ou copié, ID3 retirés),
//! le décodage de contrôle ne dit rien de plus : il est sauté. Cette confiance est étroite :
//! - elle ne vaut que pour une empreinte SHA-256 d'octets écrits par la génération en cours ;
//! - un membre de pack inclus n'y entre jamais (il peut être stéréo, à 48 kHz ou abîmé) ;
//! - seul `native_pack` la construit ; hors du module, on ne peut que la transmettre ou
//!   demander `none()`.

use std::collections::BTreeSet;

/// Empreintes SHA-256 (hexadécimal) des octets audio écrits par l'exécuteur de la génération.
/// Jamais sérialisé : c'est un témoin interne, pas un contrat avec l'interface.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ExecutorOutputs {
    digests: BTreeSet<String>,
}

impl ExecutorOutputs {
    /// Aucune confiance : tout son suit l'analyse et le plan comme avant.
    pub(crate) fn none() -> Self {
        Self::default()
    }

    /// Construit la confiance d'une génération. Réservé à `native_pack`.
    pub(in crate::native_pack) fn from_digests(digests: impl IntoIterator<Item = String>) -> Self {
        Self {
            digests: digests.into_iter().collect(),
        }
    }

    /// Une confiance arbitraire, pour éprouver la garde (confiance falsifiée).
    #[cfg(test)]
    pub(crate) fn forged(digests: impl IntoIterator<Item = String>) -> Self {
        Self::from_digests(digests)
    }

    pub(in crate::native_pack) fn contains(&self, sha256_hex: &str) -> bool {
        self.digests.contains(sha256_hex)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.digests.is_empty()
    }

    #[cfg(test)]
    pub(crate) fn digests(&self) -> &BTreeSet<String> {
        &self.digests
    }
}
