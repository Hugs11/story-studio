use crate::support::user_message::{codes, UserMessage};
use sha2::Digest as _;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::super::{AssetRequest, AssetSourceKind, PreparedAsset};
use super::advanced::format::studio_image_extension;
use super::audio::hashed_asset_name;
use crate::services::project_files::validate_existing_file_path;
use crate::support::ffmpeg::file_ext;

/// Décode une image dans le sens où l'interface la montre : l'orientation notée par le téléphone
/// (EXIF) est appliquée, comme le fait la WebView. Sans elle, une photo droite à l'écran part couchée.
/// Rend aussi `true` si l'image a été tournée : ses octets d'origine ne conviennent alors pas tels quels.
fn decode_oriented(bytes: &[u8]) -> image::ImageResult<(image::DynamicImage, bool)> {
    use image::{metadata::Orientation, ImageDecoder};
    let mut decoder = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()?
        .into_decoder()?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut image = image::DynamicImage::from_decoder(decoder)?;
    image.apply_orientation(orientation);
    Ok((image, orientation != Orientation::NoTransforms))
}

pub(crate) fn decode_upright(bytes: &[u8]) -> image::ImageResult<image::DynamicImage> {
    decode_oriented(bytes).map(|(image, _)| image)
}

/// Met une image à la taille de la Lunii **sans la déformer** : entière et centrée, sur fond noir,
/// comme le simulateur et « Image entière » de l'éditeur. Les pochettes de podcasts (carrées), les
/// miniatures YouTube (16:9) et les photos déposées n'ont pas toutes été recadrées en 4:3 avant.
/// Partagée avec le vérificateur de packs.
pub(crate) fn fit_320x240(img: image::DynamicImage) -> image::DynamicImage {
    use image::imageops::{replace, FilterType};
    if img.width() == 320 && img.height() == 240 {
        return img;
    }
    if u64::from(img.width()) * 3 == u64::from(img.height()) * 4 {
        return img.resize_exact(320, 240, FilterType::Lanczos3);
    }
    let fitted = img.resize(320, 240, FilterType::Lanczos3).to_rgba8();
    // Un dessin à fond transparent garde un fond uni : l'envoi peint tout le transparent d'une couleur.
    let see_through = fitted.pixels().any(|pixel| pixel[3] < 255);
    let bars = image::Rgba([0, 0, 0, if see_through { 0 } else { 255 }]);
    let mut canvas = image::RgbaImage::from_pixel(320, 240, bars);
    let left = i64::from((320 - fitted.width()) / 2);
    let top = i64::from((240 - fitted.height()) / 2);
    replace(&mut canvas, &fitted, left, top);
    let canvas = image::DynamicImage::ImageRgba8(canvas);
    if see_through {
        canvas
    } else {
        canvas.to_rgb8().into()
    }
}

pub(crate) fn ensure_image_320x240(bytes: &[u8], role: &str) -> Result<Option<Vec<u8>>, String> {
    let (img, turned) = decode_oriented(bytes).map_err(|e| {
        UserMessage::new(codes::GENERATION_IMAGE_ROLE_UNREADABLE)
            .param("role", (role).to_string())
            .param("reason", (e).to_string())
            .with_detail((e).to_string())
            .into_transport()
    })?;
    if !turned && img.width() == 320 && img.height() == 240 {
        return Ok(None);
    }
    let resized = fit_320x240(img);
    let mut out = Vec::new();
    resized
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .map_err(|e| {
            UserMessage::new(codes::GENERATION_IMAGE_RESIZE_FAILED)
                .param("role", (role).to_string())
                .param("reason", (e).to_string())
                .with_detail((e).to_string())
                .into_transport()
        })?;
    Ok(Some(out))
}

/// Ce qu'il faut faire d'une image, décidé sur ses **octets**.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ImagePlan {
    /// Les octets partent tels quels, sous l'extension de leur **vrai** format.
    Verbatim { extension: &'static str },
    /// Les octets sont réencodés en PNG 320×240.
    ReencodePng,
}

/// Décide du sort d'une image à partir de ce qu'elle contient, jamais de son nom.
///
/// Deux défauts se ressemblent et n'ont rien à voir :
///
/// - une image **mal étiquetée** — un JPEG nommé `.png` — partait dans
///   l'archive sous son extension mensongère. Les deux passerelles figées
///   dérivent le type d'un asset de son extension : elles lisent alors du JPEG
///   en croyant lire du PNG ;
/// - une image d'un format **hors de la liste fermée** — un `.webp`, un `.gif` —
///   déjà en 320×240 traversait sans être touchée, et disparaissait **en
///   silence** chez STUdio.
///
/// La chaîne avancée traitait déjà les deux ; la chaîne Libre nommait par
/// l'extension du fichier source. Cette fonction porte la décision commune, et
/// les deux l'empruntent.
pub(crate) fn plan_image_from_bytes(bytes: &[u8], role: &str) -> Result<ImagePlan, String> {
    let format = image::guess_format(bytes).map_err(|error| {
        UserMessage::new(codes::GENERATION_IMAGE_FORMAT_UNKNOWN)
            .param("role", (role).to_string())
            .param("reason", (error).to_string())
            .with_detail((error).to_string())
            .into_transport()
    })?;
    match studio_image_extension(format) {
        Some(extension) => Ok(ImagePlan::Verbatim { extension }),
        // Hors liste fermée : le réencodage est la seule sortie qui ne perde
        // pas le média.
        None => Ok(ImagePlan::ReencodePng),
    }
}

/// Réencode en PNG 320×240, quelles que soient les dimensions d'origine.
///
/// `ensure_image_320x240` rend `None` sur une image déjà à la bonne taille :
/// c'est ce qui laissait passer un format hors liste. Ici le réencodage est
/// inconditionnel, parce que c'est précisément ce qu'on veut de ce cas.
pub(crate) fn reencode_png_320x240(bytes: &[u8], role: &str) -> Result<Vec<u8>, String> {
    let img = decode_upright(bytes).map_err(|e| {
        UserMessage::new(codes::GENERATION_IMAGE_ROLE_UNREADABLE)
            .param("role", (role).to_string())
            .param("reason", (e).to_string())
            .with_detail((e).to_string())
            .into_transport()
    })?;
    let sized = fit_320x240(img);
    let mut out = Vec::new();
    sized
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .map_err(|e| {
            UserMessage::new(codes::GENERATION_IMAGE_RESIZE_FAILED)
                .param("role", (role).to_string())
                .param("reason", (e).to_string())
                .with_detail((e).to_string())
                .into_transport()
        })?;
    Ok(out)
}

#[cfg(test)]
pub(crate) fn stage_binary_asset(
    role: &str,
    source_path: &str,
    source_kind: &str,
    assets_dir: &Path,
    seen_assets: &mut HashMap<String, PathBuf>,
    transformed: bool,
) -> Result<PreparedAsset, String> {
    let extension = file_ext(source_path).to_ascii_lowercase();
    stage_binary_asset_as(
        role,
        source_path,
        source_kind,
        &extension,
        assets_dir,
        seen_assets,
        transformed,
    )
}

/// Le même staging, sous une **extension imposée par l'appelant**.
///
/// L'extension d'un asset n'est pas cosmétique : les deux passerelles figées en
/// dérivent le type du média. La déduire du nom du fichier source revient à
/// faire confiance à son étiquette ; quand l'appelant a lu le vrai format dans
/// les octets, c'est ce format-là qui doit nommer l'entrée d'archive.
#[allow(clippy::too_many_arguments)]
pub(crate) fn stage_binary_asset_as(
    role: &str,
    source_path: &str,
    source_kind: &str,
    extension: &str,
    assets_dir: &Path,
    seen_assets: &mut HashMap<String, PathBuf>,
    transformed: bool,
) -> Result<PreparedAsset, String> {
    stage_binary_asset_digested(
        role,
        source_path,
        source_kind,
        extension,
        assets_dir,
        seen_assets,
        transformed,
    )
    .map(|(asset, _)| asset)
}

/// Même staging, et le SHA-256 (hexadécimal) des octets mis en dossier, calculé sur les
/// octets déjà lus : aucune seconde lecture.
#[allow(clippy::too_many_arguments)]
pub(crate) fn stage_binary_asset_digested(
    role: &str,
    source_path: &str,
    source_kind: &str,
    extension: &str,
    assets_dir: &Path,
    seen_assets: &mut HashMap<String, PathBuf>,
    transformed: bool,
) -> Result<(PreparedAsset, String), String> {
    let source = validate_existing_file_path(source_path, role)?;
    let bytes = fs::read(&source).map_err(|e| {
        UserMessage::new(codes::FILES_NAMED_FILE_READ_FAILED)
            .param("role", (role).to_string())
            .param("reason", (e).to_string())
            .with_detail((e).to_string())
            .into_transport()
    })?;
    let digest = format!("{:x}", sha2::Sha256::digest(&bytes));
    let asset_name = hashed_asset_name(&bytes, extension);
    let staged_path = assets_dir.join(&asset_name);
    let deduplicated = seen_assets.contains_key(&asset_name);
    if !deduplicated {
        fs::write(&staged_path, &bytes).map_err(|e| {
            UserMessage::new(codes::GENERATION_PREPARED_ASSET_WRITE_FAILED)
                .param("staged_path", (staged_path.display()).to_string())
                .param("reason", (e).to_string())
                .with_detail((e).to_string())
                .into_transport()
        })?;
        seen_assets.insert(asset_name.clone(), staged_path.clone());
    }

    Ok((
        PreparedAsset {
            role: role.to_string(),
            source_path: source.to_string_lossy().to_string(),
            source_kind: source_kind.to_string(),
            staged_asset_name: asset_name,
            staged_asset_path: staged_path.to_string_lossy().to_string(),
            transformed,
            deduplicated,
        },
        digest,
    ))
}

pub(crate) fn stage_binary_asset_bytes(
    role: &str,
    original_name: &str,
    bytes: &[u8],
    assets_dir: &Path,
    seen_assets: &mut HashMap<String, PathBuf>,
) -> Result<PreparedAsset, String> {
    let extension = file_ext(original_name).to_ascii_lowercase();
    if extension.is_empty() {
        return Err(UserMessage::new(codes::IMPORT_ASSET_EXTENSION_MISSING)
            .param("original_name", (original_name).to_string())
            .into_transport());
    }
    let asset_name = hashed_asset_name(bytes, &extension);
    let staged_path = assets_dir.join(&asset_name);
    let deduplicated = seen_assets.contains_key(&asset_name);
    if !deduplicated {
        fs::write(&staged_path, bytes).map_err(|e| {
            UserMessage::new(codes::IMPORT_ASSET_FILE_WRITE_FAILED)
                .param("staged_path", (staged_path.display()).to_string())
                .param("reason", (e).to_string())
                .with_detail((e).to_string())
                .into_transport()
        })?;
        seen_assets.insert(asset_name.clone(), staged_path.clone());
    }

    let source_kind = if matches!(
        extension.as_str(),
        "mp3" | "wav" | "ogg" | "m4a" | "aac" | "webm" | "flac"
    ) {
        "audio"
    } else {
        "image"
    };

    Ok(PreparedAsset {
        role: role.to_string(),
        source_path: format!("zip://{}", original_name),
        source_kind: source_kind.to_string(),
        staged_asset_name: asset_name,
        staged_asset_path: staged_path.to_string_lossy().to_string(),
        transformed: false,
        deduplicated,
    })
}

pub(crate) fn image_request(role: &str, source_path: &str) -> AssetRequest {
    AssetRequest {
        role: role.to_string(),
        source_path: source_path.to_string(),
        source_kind: AssetSourceKind::Image,
        leading_silence_sec: 0.0,
        trailing_silence_sec: 0.0,
        audio_label: super::audio::stage_audio_label(""),
        entry_id: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encoded(format: image::ImageFormat) -> Vec<u8> {
        let image = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            320,
            240,
            image::Rgb([7, 9, 11]),
        ));
        let mut bytes = Vec::new();
        image
            .write_to(&mut std::io::Cursor::new(&mut bytes), format)
            .expect("encoder l'image de banc");
        bytes
    }

    /// Le vrai format nomme l'entrée d'archive, pas l'étiquette du fichier.
    ///
    /// Un JPEG appelé `.png` partait sous `.png`. Les deux passerelles figées
    /// dérivent le type d'un asset de son extension : elles lisaient alors du
    /// JPEG en croyant lire du PNG.
    #[test]
    fn a_mislabelled_image_is_named_by_what_it_really_contains() {
        let jpeg = encoded(image::ImageFormat::Jpeg);
        assert_eq!(
            plan_image_from_bytes(&jpeg, "root/image").expect("plan"),
            ImagePlan::Verbatim { extension: "jpg" }
        );

        let png = encoded(image::ImageFormat::Png);
        assert_eq!(
            plan_image_from_bytes(&png, "root/image").expect("plan"),
            ImagePlan::Verbatim { extension: "png" }
        );
    }

    /// Un format hors liste fermée est réencodé, même déjà à la bonne taille.
    ///
    /// Un `.webp` de 320×240 traversait sans être touché et disparaissait **en
    /// silence** chez STUdio. `ensure_image_320x240` ne pouvait pas l'attraper
    /// — elle rend `None` sur une image déjà dimensionnée.
    #[test]
    fn an_image_outside_the_closed_list_is_reencoded_even_at_the_right_size() {
        let webp = encoded(image::ImageFormat::WebP);
        assert_eq!(
            plan_image_from_bytes(&webp, "root/image").expect("plan"),
            ImagePlan::ReencodePng
        );
        // La garde historique ne le voyait pas passer.
        assert_eq!(
            ensure_image_320x240(&webp, "root/image").expect("taille"),
            None
        );
        // Le réencodage inconditionnel, lui, le rattrape.
        let png = reencode_png_320x240(&webp, "root/image").expect("réencodage");
        assert_eq!(
            image::guess_format(&png).expect("format relu"),
            image::ImageFormat::Png
        );
        let decoded = image::load_from_memory(&png).expect("image relue");
        assert_eq!((decoded.width(), decoded.height()), (320, 240));
    }

    /// Le réencodage ne redimensionne pas ce qui est déjà à la bonne taille.
    #[test]
    fn reencoding_preserves_dimensions_that_are_already_right() {
        let gif = encoded(image::ImageFormat::Gif);
        let png = reencode_png_320x240(&gif, "root/image").expect("réencodage");
        let decoded = image::load_from_memory(&png).expect("image relue");
        assert_eq!((decoded.width(), decoded.height()), (320, 240));
    }

    /// Largeur et hauteur du motif clair, mesurées par le centre de l'image rendue.
    fn bright_size(png: &[u8]) -> (usize, usize) {
        let out = image::load_from_memory(png).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (320, 240));
        (
            (0..320).filter(|x| out.get_pixel(*x, 120)[0] > 128).count(),
            (0..240).filter(|y| out.get_pixel(160, *y)[0] > 128).count(),
        )
    }

    /// Un carré reste un carré, quelle que soit la forme de l'image : pochette carrée, miniature
    /// 16:9, photo verticale. Les bords ajoutés sont noirs.
    #[test]
    fn an_image_that_is_not_4_3_keeps_its_proportions() {
        for (width, height) in [(600u32, 600u32), (1280, 720), (600, 800)] {
            let side = width.min(height) / 3;
            let (left, top) = ((width - side) / 2, (height - side) / 2);
            let source = image::RgbImage::from_fn(width, height, |x, y| {
                let inside = (left..left + side).contains(&x) && (top..top + side).contains(&y);
                image::Rgb(if inside { [255; 3] } else { [60; 3] })
            });
            for format in [image::ImageFormat::Png, image::ImageFormat::WebP] {
                let mut bytes = Vec::new();
                image::DynamicImage::ImageRgb8(source.clone())
                    .write_to(&mut std::io::Cursor::new(&mut bytes), format)
                    .unwrap();
                for out in [
                    ensure_image_320x240(&bytes, "r").unwrap().unwrap(),
                    reencode_png_320x240(&bytes, "r").unwrap(),
                ] {
                    let (w, h) = bright_size(&out);
                    assert!(w.abs_diff(h) <= 2, "{width}x{height} : carré {w}x{h}");
                    let corner = *image::load_from_memory(&out)
                        .unwrap()
                        .to_rgb8()
                        .get_pixel(0, 0);
                    assert_eq!(corner, image::Rgb([0, 0, 0]), "{width}x{height}");
                }
            }
        }
    }

    /// Une image déjà en 4:3 sort comme avant, au pixel près.
    #[test]
    fn a_4_3_image_is_resized_exactly_as_before() {
        let source = image::DynamicImage::ImageRgb8(image::RgbImage::from_fn(800, 600, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, ((x * y) % 256) as u8])
        }));
        let mut bytes = Vec::new();
        source
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        let out = ensure_image_320x240(&bytes, "r").unwrap().unwrap();
        let before = source.resize_exact(320, 240, image::imageops::FilterType::Lanczos3);
        assert_eq!(
            image::load_from_memory(&out).unwrap().to_rgb8(),
            before.to_rgb8()
        );
    }

    /// Photo verticale de téléphone : le capteur est couché, l'EXIF dit de la redresser.
    #[test]
    fn a_phone_photo_is_turned_upright() {
        let sensor = image::RgbImage::from_fn(800, 600, |x, _| {
            image::Rgb(if x < 400 {
                [220, 20, 20]
            } else {
                [20, 20, 220]
            })
        });
        let mut jpeg = Vec::new();
        image::DynamicImage::ImageRgb8(sensor)
            .write_to(
                &mut std::io::Cursor::new(&mut jpeg),
                image::ImageFormat::Jpeg,
            )
            .unwrap();
        // Segment APP1 minimal : une seule étiquette, orientation 6 (quart de tour à droite).
        let mut exif = vec![0xFF, 0xE1, 0x00, 0x22];
        exif.extend_from_slice(
            b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0",
        );
        jpeg.splice(2..2, exif);
        let out = ensure_image_320x240(&jpeg, "r").unwrap().unwrap();
        let out = image::load_from_memory(&out).unwrap().to_rgb8();
        assert!(out.get_pixel(160, 30)[0] > 150, "rouge en haut");
        assert!(out.get_pixel(160, 210)[2] > 150, "bleu en bas");
        assert_eq!(
            *out.get_pixel(5, 120),
            image::Rgb([0, 0, 0]),
            "bande à gauche"
        );
    }

    /// Un dessin à fond transparent garde un fond uni, sans bandes d'une autre couleur.
    #[test]
    fn a_transparent_drawing_keeps_a_single_background() {
        let source = image::RgbaImage::from_fn(300, 300, |x, _| {
            image::Rgba([200, 0, 0, if x < 150 { 255 } else { 0 }])
        });
        let mut bytes = Vec::new();
        image::DynamicImage::ImageRgba8(source)
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        let out = ensure_image_320x240(&bytes, "r").unwrap().unwrap();
        let out = image::load_from_memory(&out).unwrap().to_rgba8();
        assert_eq!(out.get_pixel(2, 120)[3], 0, "bande");
        assert_eq!(out.get_pixel(260, 120)[3], 0, "fond du dessin");
        assert_eq!(out.get_pixel(80, 120)[3], 255, "dessin");
    }
}
