//! Pack files dropped on the catalogue screen: indexed where they are when a
//! followed folder already holds them, otherwise copied into the application's
//! own folder. The dropped file is only ever read.
use super::{
    files::publish::require_space, grouping::Scanned, refresh::resolve_existing, store::Store,
    RepatriationTarget, Result,
};
use crate::support::{
    paths::path_for_frontend,
    user_message::{codes, UserMessage},
};
use rusqlite::params;
use serde::Serialize;
use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedPack {
    /// Cards of the archive (several for a multipack).
    pub fiche_ids: Vec<String>,
    /// The catalogue already held this content: nothing was copied.
    pub already_present: bool,
    pub catalogue_revision: i64,
}

fn unreadable(path: &Path) -> UserMessage {
    UserMessage::new(codes::CATALOG_PACK_READ_FAILED).param("path", path_for_frontend(path))
}

fn holds_a_pack(items: &[Scanned]) -> bool {
    items
        .iter()
        .any(|item| item.observation.state == "available")
}

/// Early exit at the first difference; both files have the same size.
fn same_content(a: &Path, b: &Path) -> std::io::Result<bool> {
    const BLOCK: u64 = 256 * 1024;
    let (mut a, mut b) = (File::open(a)?, File::open(b)?);
    let (mut left, mut right) = (Vec::new(), Vec::new());
    loop {
        left.clear();
        right.clear();
        a.by_ref().take(BLOCK).read_to_end(&mut left)?;
        b.by_ref().take(BLOCK).read_to_end(&mut right)?;
        if left != right {
            return Ok(false);
        }
        if left.is_empty() {
            return Ok(true);
        }
    }
}

impl Store {
    pub fn add_dropped_pack(
        &self,
        dropped: &Path,
        workspace: &Path,
        cache: &Path,
        data: &Path,
    ) -> Result<AddedPack> {
        let extension = dropped
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .filter(|e| matches!(e.as_str(), "zip" | "7z"))
            .ok_or_else(|| unreadable(dropped))?;
        if !dropped.is_absolute() {
            return Err(unreadable(dropped));
        }
        let path = std::fs::canonicalize(dropped).map_err(|_| unreadable(dropped))?;
        let size = std::fs::metadata(&path)
            .ok()
            .filter(|m| m.is_file())
            .ok_or_else(|| unreadable(dropped))?
            .len();
        let cancel = AtomicBool::new(false);
        let _heavy = self.scans.heavy.lock().map_err(super::store::error)?;

        if let Some(source) = self.source_holding(&path, cache, data)? {
            let already_present = self.available_at(&path)?;
            let items = self.observe_listening(&source, &path, &super::scan::token(&path), &cancel);
            if !holds_a_pack(&items) {
                return Err(unreadable(dropped));
            }
            let revision = self
                .publish_targeted(
                    &uuid::Uuid::new_v4().to_string(),
                    self.sources_revision()?,
                    &source,
                    &items,
                    &[],
                )?
                .revision;
            return self.added_pack(&path, already_present, revision);
        }
        if let Some(known) = self.identical_archive(&path, size)? {
            let revision =
                self.read(|c| c.query_row("SELECT revision FROM catalogue", [], |r| r.get(0)))?;
            return self.added_pack(&known, true, revision);
        }

        // Metadata only: a file that is not a pack never reaches the disk.
        let before = super::scan::token(&path).map_err(|_| unreadable(dropped))?;
        if !super::analyze::analyze_with(&path, &cancel, false)
            .is_ok_and(|found| found.iter().any(|o| o.state == "available"))
        {
            return Err(unreadable(dropped));
        }
        let target = RepatriationTarget::prepare(workspace)?;
        require_space(&target.directory, size)?;
        let stem = dropped
            .file_stem()
            .and_then(|s| s.to_str())
            .map(super::device_cards::bounded_stem)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Pack".into());
        let (stored, revision) =
            self.store_in_managed_folder(&path, workspace, &stem, &extension, |source, copy| {
                // Still downloading while it was copied: the copy may be torn.
                if super::scan::token(&path).ok().as_ref() != Some(&before) {
                    return Err(unreadable(dropped));
                }
                let items =
                    self.observe_listening(source, copy, &super::scan::token(copy), &cancel);
                if holds_a_pack(&items) {
                    Ok(items)
                } else {
                    Err(unreadable(dropped))
                }
            })?;
        self.added_pack(&stored, false, revision)
    }

    /// Active source whose scan reads this file (the innermost one).
    fn source_holding(&self, path: &Path, cache: &Path, data: &Path) -> Result<Option<String>> {
        let holding = self
            .all_sources()?
            .items
            .into_iter()
            .filter(|source| source.status == "active")
            .map(|source| (resolve_existing(&source.native_path), source.id))
            .filter(|(root, _)| super::walk::within_source(root, path))
            .max_by_key(|(root, _)| root.components().count());
        let Some((_, id)) = holding else {
            return Ok(None);
        };
        let scanned = matches!(
            self.exclusions(cache, data)?.classify(path, Some(path)),
            Ok(None)
        );
        Ok(scanned.then_some(id))
    }

    fn available_at(&self, path: &Path) -> Result<bool> {
        let key = path_key(path)?;
        self.read(|c| {
            c.query_row(
                "SELECT EXISTS(SELECT 1 FROM exemplar e JOIN cache.observation o ON o.exemplar_id=e.id WHERE json_extract(e.anchor_json,'$.pathKey')=json(?1) AND e.retired=0 AND o.state='available')",
                [key],
                |r| r.get(0),
            )
        })
    }

    /// Reachable catalogue archive with the same bytes. Only files of the very
    /// same size are read.
    fn identical_archive(&self, path: &Path, size: u64) -> Result<Option<PathBuf>> {
        let candidates = self.read(|c| {
            c.prepare("SELECT DISTINCT json_extract(e.anchor_json,'$.path') FROM exemplar e JOIN cache.observation o ON o.exemplar_id=e.id WHERE e.retired=0 AND o.state='available' AND o.byte_size=?1 AND EXISTS(SELECT 1 FROM cache.coverage v JOIN source s ON s.id=v.source_id LEFT JOIN source_health h ON h.source_id=s.id WHERE v.exemplar_id=e.id AND s.status='active' AND COALESCE(h.availability,'available')<>'unavailable') ORDER BY 1")?
                .query_map([size as i64], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })?;
        Ok(candidates.into_iter().map(PathBuf::from).find(|known| {
            std::fs::metadata(known).is_ok_and(|m| m.is_file() && m.len() == size)
                && same_content(path, known).unwrap_or(false)
        }))
    }

    fn added_pack(&self, path: &Path, already_present: bool, revision: i64) -> Result<AddedPack> {
        let key = path_key(path)?;
        let (fiche_ids, catalogue_revision) = self.write(|tx| {
            let ids = tx
                .prepare("SELECT DISTINCT COALESCE(g.target_id,e.fiche_id) FROM exemplar e JOIN cache.observation o ON o.exemplar_id=e.id LEFT JOIN fiche_grouping g ON g.fiche_id=e.fiche_id WHERE json_extract(e.anchor_json,'$.pathKey')=json(?1) AND e.retired=0 AND o.state='available' ORDER BY e.rowid")
                .and_then(|mut q| {
                    q.query_map([&key], |r| r.get::<_, String>(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .map_err(super::store::error)?;
            // Same rule as a full scan: a copy that is back revives its card.
            let mut revived = 0;
            for id in &ids {
                revived += tx
                    .execute("DELETE FROM fiche_forgotten WHERE fiche_id=?1", params![id])
                    .map_err(super::store::error)?;
            }
            if revived > 0 {
                tx.execute("UPDATE catalogue SET revision=revision+1", [])
                    .map_err(super::store::error)?;
                return Ok((ids, revision + 1));
            }
            Ok((ids, revision))
        })?;
        Ok(AddedPack {
            fiche_ids,
            already_present,
            catalogue_revision,
        })
    }
}

fn path_key(path: &Path) -> Result<String> {
    serde_json::to_string(&super::path_identity::key(path)).map_err(super::store::error)
}

#[cfg(test)]
#[path = "dropped_packs_tests.rs"]
mod tests;
