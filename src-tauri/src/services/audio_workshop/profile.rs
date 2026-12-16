//! Le profil v1 fige le résultat sonore : bornes, fréquence, canaux et
//! rabattement, gains, courbes et micro-fondus, filtres swr, écrêtage,
//! quantification et tramage. Un changement sonore reçoit un nouvel identifiant.
//! Le partage des processus de décodage, les tailles des tampons et les
//! arguments sans effet sonore peuvent évoluer sous le même identifiant si
//! le PCM s16 du montage de référence reste identique bit pour bit.
//! Le décodage et swr peuvent différer d'un OS à l'autre (rarement ±1 LSB
//! après quantification). Les calculs de gain et de fondu en virgule flottante
//! dépendent aussi de la plateforme. À PCM identique, la quantification v1
//! donne exactement les mêmes codes s16 sur les trois OS. Le rendu de
//! référence fige l'empreinte Windows et peut demander une empreinte par OS.

use std::path::Path;
use std::process::Command;

use crate::support::ffmpeg::audio_stream_specifier;

pub(super) use super::units::TIMELINE_RATE as V1_RATE;

const V1_SWR_FILTER_SIZE: u64 = 64;
const V1_SWR_OPTIONS: &str =
    "resampler=swr:filter_size=64:phase_shift=10:cutoff=0.97:rematrix_maxval=1.0";
const V1_FFMPEG_ARGS: &[&str] = &["-hide_banner", "-loglevel", "error", "-xerror", "-nostdin"];

// Le démuxeur MP3 peut livrer les champs APEv2 sans en-tête comme un
// dernier paquet audio. Borner le fichier conserve le seek et -xerror.
fn mp3_audio_end(path: &Path) -> Option<u64> {
    use std::io::{Read, Seek, SeekFrom};

    if !path.extension()?.eq_ignore_ascii_case("mp3") {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    // Une ID3v1 de 128 octets peut encore suivre le pied APE.
    let start = file.seek(SeekFrom::End(-160)).ok()?;
    let mut tail = [0; 160];
    file.read_exact(&mut tail).ok()?;
    let offset = if &tail[32..35] == b"TAG" { 0 } else { 128 };
    let tag = &tail[offset..offset + 32];
    if &tag[..8] != b"APETAGEX" || tag[8..12] != 2000u32.to_le_bytes() || tag[20..24] != [0; 4] {
        return None;
    }
    // La taille inclut le pied.
    let size = u32::from_le_bytes(tag[12..16].try_into().unwrap());
    (start + offset as u64).checked_sub(u64::from(size.checked_sub(32)?))
}

pub(super) fn decoder_input<'a>(command: &'a mut Command, path: &Path) -> &'a mut Command {
    if let Some(end) = mp3_audio_end(path) {
        let mut input = std::ffi::OsString::from("subfile:");
        input.push(path);
        command
            .arg("-end")
            .arg(end.to_string())
            .arg("-i")
            .arg(input)
    } else {
        command.arg("-i").arg(path)
    }
}

/// Décodage intégral depuis l'origine, en f32 entrelacé. Une source
/// rééchantillonnée est toujours suivie de silence avant conversion. La
/// marge couvre deux fois le filtre en trames natives et en trames de sortie.
pub(super) fn v1_decoder_command(
    ffmpeg: &Path,
    path: &Path,
    stream: u32,
    native_rate: u32,
    channels: usize,
) -> Command {
    v1_decoder_command_window(ffmpeg, path, stream, native_rate, channels, None, None)
}

/// Même chaîne de filtres que `v1_decoder_command`, démarrée à `start_native`
/// (trame native, positionnement précis du décodeur) et bornée à `limit_frames`
/// trames de sortie. Le démarrage doit tomber sur une phase swr identique à celle
/// d'un décodage depuis l'origine : l'appelant l'aligne (voir `provider::direct`).
pub(super) fn v1_decoder_command_window(
    ffmpeg: &Path,
    path: &Path,
    stream: u32,
    native_rate: u32,
    channels: usize,
    start_native: Option<u64>,
    limit_frames: Option<u64>,
) -> Command {
    let layout = if channels == 1 { "mono" } else { "stereo" };
    let mut filter = format!("aresample={V1_RATE}:{V1_SWR_OPTIONS}:ochl={layout}:osf=flt:tsf=fltp");
    if native_rate != V1_RATE {
        let span = 2 * V1_SWR_FILTER_SIZE;
        let pad = span.max((span * u64::from(native_rate)).div_ceil(V1_RATE.into()));
        filter = format!("apad=pad_len={pad},{filter}");
    }
    let mut command = Command::new(ffmpeg);
    command.args(V1_FFMPEG_ARGS);
    if let Some(start) = start_native.filter(|start| *start > 0) {
        // Une demi-trame avant la trame voulue : la première trame gardée est
        // exactement `start`, malgré l'arrondi à la microseconde.
        let micros =
            ((2 * u128::from(start) - 1) * 1_000_000).div_ceil(2 * u128::from(native_rate));
        command.arg("-ss").arg(format!("{micros}us"));
    }
    decoder_input(&mut command, path)
        .arg("-map")
        .arg(audio_stream_specifier(Some(stream)))
        .arg("-af")
        .arg(filter)
        .arg("-ac")
        .arg(channels.to_string());
    if let Some(frames) = limit_frames {
        let micros = (u128::from(frames) * 1_000_000).div_ceil(u128::from(V1_RATE)) + 1_000;
        command.arg("-t").arg(format!("{micros}us"));
    }
    command.args(["-f", "f32le", "-c:a", "pcm_f32le", "pipe:1"]);
    command
}

/// Encodage direct des codes PCM s16 entrelacés en FLAC 16 bits.
pub(super) fn v1_encoder_command(ffmpeg: &Path, path: &Path, channels: usize) -> Command {
    let mut command = Command::new(ffmpeg);
    command
        .args(V1_FFMPEG_ARGS)
        .args(["-noauto_conversion_filters", "-n", "-f", "s16le", "-ar"])
        .arg(V1_RATE.to_string())
        .arg("-ac")
        .arg(channels.to_string())
        .args([
            "-i",
            "pipe:0",
            "-sample_fmt",
            "s16",
            "-c:a",
            "flac",
            "-f",
            "flac",
        ])
        .arg(path);
    command
}

/// Une source mono reste mono au décodage et est recopiée sur chaque canal de
/// sortie. Les autres sont décodées en stéréo, avec rabattement normalisé
/// par swr si besoin (`rematrix_maxval=1.0`).
/// Une recette sans source est mono.
pub(super) fn v1_channels(channels: u16) -> usize {
    if channels == 1 {
        1
    } else {
        2
    }
}

/// Gain de piste et de bloc additionnés en dB avant conversion en amplitude.
pub(super) fn v1_gain(track_db: f64, block_db: f64) -> f32 {
    10.0_f32.powf(((track_db + block_db) / 20.0) as f32)
}

/// 10 ms aux bords nus, y compris en début de fichier. Au plus une demi-durée de chaîne,
/// avec multiplication des enveloppes en cas de recouvrement. Une jonction
/// continue réunit deux blocs contigus en source et sur la ligne de temps,
/// de même source et gain, sans fondu à leur jonction.
pub(super) fn v1_declick(duration: u64) -> u64 {
    441.min(duration / 2)
}

/// Linéaire en amplitude, de zéro à un sur les trames effectivement occupées.
/// Avec une seule trame, le bord extérieur vaut zéro.
pub(super) fn v1_linear(inward: u64, length: u64) -> f32 {
    if inward >= length {
        1.0
    } else {
        inward as f32 / (length - 1).max(1) as f32
    }
}

/// Partage de [jonction - avant, jonction + après), trame impaire à droite.
pub(super) fn v1_crossfade_margin(length: u64) -> (u64, u64) {
    let before = length / 2;
    (before, length - before)
}

/// Puissance constante. Le sinus lu à rebours donne le cosinus sortant.
/// Une jonction d'une seule trame utilise le milieu de la courbe.
pub(super) fn v1_crossfade(inward: u64, length: u64) -> f32 {
    let progress = if length == 1 {
        0.5
    } else {
        inward as f32 / (length - 1) as f32
    };
    (progress * std::f32::consts::FRAC_PI_2).sin()
}

/// Après la somme f32 dans l'ordre des pistes, les NaN deviennent des zéros.
/// Les valeurs hors [-1, 1], y compris ±inf, sont écrêtées et comptées.
pub(super) const V1_CLIP: f32 = 1.0;

/// Unique quantification (f32 vers s16). Le TPDF est la différence de deux
/// tirages uniformes en unités d'un LSB, indexés par la trame absolue et le
/// canal. Un zéro exact reste à zéro, quelle que soit sa position.
pub(super) fn v1_quantize_frames(
    first: u64,
    channels: usize,
    samples: &[f32],
) -> impl Iterator<Item = i16> + '_ {
    samples
        .chunks_exact(channels)
        .enumerate()
        .flat_map(move |(offset, frame)| {
            frame
                .iter()
                .enumerate()
                .map(move |(channel, &sample)| v1_quantize(sample, first + offset as u64, channel))
        })
}

fn v1_quantize(sample: f32, frame: u64, channel: usize) -> i16 {
    if sample == 0.0 {
        return 0;
    }
    // Deux canaux possibles, deux tirages par canal, y compris en mono.
    let counter = 4 * frame + 2 * channel as u64;
    let dither = v1_uniform(counter) - v1_uniform(counter + 1);
    // Arrondi au plus proche (demis éloignés de zéro), puis saturation s16.
    (f64::from(sample) * 32_768.0 + dither).round() as i16
}

fn v1_uniform(counter: u64) -> f64 {
    // SplitMix64 indexé : état initial v1 + compteur × incrément, modulo 2⁶⁴.
    let mut word = 0x6d2b_79f5_u64.wrapping_add(counter.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    word = (word ^ (word >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    word = (word ^ (word >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    f64::from(((word ^ (word >> 31)) >> 40) as u32) / 16_777_216.0
}

/// Identifiant du premier profil de rendu.
pub(crate) const RENDER_PROFILE_V1: &str = "v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OutputFormat {
    Flac,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ComputeFormat {
    /// Calcul en flottant 32 bits, une seule quantification à la sortie.
    Float32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Resampler {
    /// Rééchantillonneur intégré de ffmpeg (swr), haute qualité. Commun aux trois
    /// OS (SoXR est absent du ffmpeg Windows embarqué). Les paramètres sont
    /// ceux de `V1_SWR_OPTIONS`.
    FfmpegSwrHighQuality,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RenderProfile {
    pub id: &'static str,
    pub output_format: OutputFormat,
    pub output_bit_depth: u8,
    pub compute_format: ComputeFormat,
    pub resampler: Resampler,
}

pub(crate) const PROFILE_V1: RenderProfile = RenderProfile {
    id: RENDER_PROFILE_V1,
    output_format: OutputFormat::Flac,
    output_bit_depth: 16,
    compute_format: ComputeFormat::Float32,
    resampler: Resampler::FfmpegSwrHighQuality,
};

/// Profil déclaré sous cet identifiant, `None` s'il est inconnu.
pub(crate) fn render_profile(id: &str) -> Option<&'static RenderProfile> {
    (id == RENDER_PROFILE_V1).then_some(&PROFILE_V1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v1_quantization_codes_are_frozen() {
        let quarter_lsb = 0.25 / 32_768.0;
        let samples = [
            0.0,
            -0.0,
            quarter_lsb,
            quarter_lsb,
            -quarter_lsb,
            -quarter_lsb,
            0.3125,
            -0.21875,
            1.0,
            -1.0,
            1.25,
            -1.25,
            quarter_lsb,
            quarter_lsb,
            0.0,
            // Avec le bruit de ces positions, les deux valeurs tombent
            // exactement sur les seuils +0,5 LSB et -0,5 LSB.
            -2_840_959.0 / 549_755_813_888.0,
            -8_986_916.0 / 549_755_813_888.0,
            -quarter_lsb,
        ];
        let codes = v1_quantize_frames(17, 2, &samples).collect::<Vec<_>>();
        assert_eq!(
            codes,
            [0, 0, 0, 0, 0, 0, 10240, -7168, 32767, -32768, 32767, -32768, 1, 1, 0, 1, -1, -1]
        );
    }

    /// Échantillons f32 d'une sortie `-f f32le`.
    fn floats(bytes: &[u8]) -> Vec<f32> {
        bytes
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes(b.try_into().unwrap()))
            .collect()
    }

    /// La loi de rabattement mono est écrite deux fois (profil appareil du pack,
    /// profil v1 de l'atelier). Même source, mêmes sorties : le pack rabat
    /// directement en mono, l'atelier décode en stéréo (rabattement swr normalisé)
    /// puis le pack rabat ce rendu en mono. Les deux chemins de ffmpeg du pack
    /// (filtre explicite de mesure, rabattement d'encodage) sont comparés.
    /// Oracle : ffmpeg réel, aucune valeur copiée du code testé.
    #[test]
    fn device_and_workshop_downmix_laws_agree_for_stereo_and_5_1() {
        use crate::services::audio_workshop::render::ffmpeg_tests::{
            ffmpeg, generate, run, Scratch,
        };
        use crate::support::audio_norm::{
            DEVICE_DOWNMIX_FILTER, DEVICE_ENCODE_DOWNMIX_FILTER, DEVICE_ENCODE_SWR_ARGS,
        };

        let ffmpeg = ffmpeg();
        let scratch = Scratch::new();
        let sources = [
            (
                "stereo",
                "aevalsrc=0.5*sin(2*PI*300*t)|0.2*sin(2*PI*777*t+1):s=44100:d=1",
                2usize,
            ),
            (
                "5.1",
                "aevalsrc=0.30*sin(2*PI*210*t)|0.25*sin(2*PI*330*t)|0.40*sin(2*PI*440*t)|0.35*sin(2*PI*55*t)|0.20*sin(2*PI*550*t)|0.15*sin(2*PI*660*t):c=5.1:s=44100:d=1",
                6,
            ),
        ];
        for (name, signal, channels) in sources {
            let source = scratch.file(&format!("{name}.wav"));
            generate(&ffmpeg, signal, &["-c:a", "pcm_f32le"], &source);
            let source_str = source.to_str().unwrap();

            let pack_filter = floats(&run(
                &ffmpeg,
                &[
                    "-i",
                    source_str,
                    "-af",
                    DEVICE_DOWNMIX_FILTER,
                    "-f",
                    "f32le",
                    "pipe:1",
                ],
            ));
            let pack_encode = floats(&run(
                &ffmpeg,
                &[
                    "-i",
                    source_str,
                    DEVICE_ENCODE_SWR_ARGS[0],
                    DEVICE_ENCODE_SWR_ARGS[1],
                    "-af",
                    DEVICE_ENCODE_DOWNMIX_FILTER,
                    "-f",
                    "f32le",
                    "pipe:1",
                ],
            ));

            let mut decoder =
                v1_decoder_command(&ffmpeg, &source, 0, 44_100, v1_channels(channels as u16));
            crate::support::ffmpeg::apply_no_window(&mut decoder);
            let decoded = decoder.stdin(std::process::Stdio::null()).output().unwrap();
            assert!(decoded.status.success(), "{name}");
            let stereo = scratch.file(&format!("{name}-atelier.f32"));
            std::fs::write(&stereo, &decoded.stdout).unwrap();
            let workshop = floats(&run(
                &ffmpeg,
                &[
                    "-f",
                    "f32le",
                    "-ar",
                    "44100",
                    "-ac",
                    "2",
                    "-i",
                    stereo.to_str().unwrap(),
                    "-af",
                    DEVICE_DOWNMIX_FILTER,
                    "-f",
                    "f32le",
                    "pipe:1",
                ],
            ));

            assert!(pack_filter.len() >= 44_000, "{name}: source vide");
            assert_eq!(pack_filter.len(), workshop.len(), "{name}: longueurs");
            assert_eq!(
                pack_filter.len(),
                pack_encode.len(),
                "{name}: longueurs encodage"
            );
            let worst = |a: &[f32], b: &[f32]| {
                a.iter()
                    .zip(b)
                    .map(|(x, y)| (x - y).abs())
                    .fold(0.0_f32, f32::max)
            };
            // Égalité des octets PCM (les bits des f32) : aucune tolérance.
            let bits = |a: &[f32]| a.iter().map(|x| x.to_bits()).collect::<Vec<u32>>();
            // Un facteur 2 sur la loi ferait ~0,1 d'écart ; un coefficient 0,7071 au
            // lieu de 1/racine(2) fait 1e-6 à 1e-5 (6,7e-6 en stéréo, 1,1e-6 en 5.1).
            assert!(
                bits(&pack_filter) == bits(&pack_encode),
                "{name}: filtre de mesure et encodage divergent de {}",
                worst(&pack_filter, &pack_encode)
            );
            if channels == 2 {
                assert!(
                    bits(&pack_filter) == bits(&workshop),
                    "{name}: pack et atelier divergent de {}",
                    worst(&pack_filter, &workshop)
                );
            } else {
                // En 5.1 l'atelier applique deux matrices successives (rabattement
                // swr 5.1 vers stéréo à l'import, puis loi du pack stéréo vers mono),
                // le pack une seule : les arrondis f32 diffèrent. Mesuré (Windows,
                // ffmpeg embarqué) : écart absolu max 2,98e-8, jusqu'à 384 ulp près
                // de zéro, donc la borne est absolue et non en ulp. 5e-8 laisse une
                // marge ; à confirmer sur Fedora et macOS (non mesuré là).
                assert!(
                    worst(&pack_filter, &workshop) <= 5e-8,
                    "{name}: pack et atelier divergent de {}",
                    worst(&pack_filter, &workshop)
                );
            }
        }
    }

    #[test]
    fn v1_ffmpeg_arguments_are_frozen() {
        let ffmpeg = Path::new("ffmpeg");
        let input = Path::new("source audio.wav");
        let output = Path::new("produit.partial");
        for (command, expected) in [
            (
                v1_decoder_command(ffmpeg, input, 2, 48_000, 2),
                &[
                    "-hide_banner", "-loglevel", "error", "-xerror", "-nostdin",
                    "-i", "source audio.wav", "-map", "0:a:2",
                    "-af", "apad=pad_len=140,aresample=44100:resampler=swr:filter_size=64:phase_shift=10:cutoff=0.97:rematrix_maxval=1.0:ochl=stereo:osf=flt:tsf=fltp",
                    "-ac", "2", "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1",
                ][..],
            ),
            (
                v1_decoder_command(ffmpeg, input, 0, 44_100, 1),
                &[
                    "-hide_banner", "-loglevel", "error", "-xerror", "-nostdin",
                    "-i", "source audio.wav", "-map", "0:a:0",
                    "-af", "aresample=44100:resampler=swr:filter_size=64:phase_shift=10:cutoff=0.97:rematrix_maxval=1.0:ochl=mono:osf=flt:tsf=fltp",
                    "-ac", "1", "-f", "f32le", "-c:a", "pcm_f32le", "pipe:1",
                ][..],
            ),
            (
                v1_encoder_command(ffmpeg, output, 2),
                &[
                    "-hide_banner", "-loglevel", "error", "-xerror", "-nostdin",
                    "-noauto_conversion_filters", "-n", "-f", "s16le", "-ar", "44100", "-ac", "2",
                    "-i", "pipe:0", "-sample_fmt", "s16", "-c:a", "flac", "-f", "flac", "produit.partial",
                ][..],
            ),
        ] {
            assert_eq!(command.get_program(), ffmpeg.as_os_str());
            assert!(command.get_args().eq(expected.iter().copied()), "{command:?}");
        }
    }
}
