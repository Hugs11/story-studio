#!/usr/bin/env python3
"""Prépare les pictogrammes de la bibliothèque à partir des SVG Fluent Emoji « High Contrast ».

Chaque dessin devient un PNG 320 × 240 fini, opaque, RGB 8 bits, dessin clair sur fond noir, prêt à
être copié tel quel dans un projet puis dans un pack. Le manifeste `src/pictograms/manifest.json`
associe à chaque clé stable (séquence Unicode complète en hexadécimal, points de code séparés par
`-`, sélecteurs de variante et liants conservés) son groupe, son SVG source et l'empreinte SHA-256
des octets du PNG.

Conversion : rendu librsvg du document entier dans un cadre carré de 200 px centré
dans 320 × 240, composition sur blanc, luminance Rec. 709 inversée puis étirée par 255 / 222 et
saturée. Le trait #212121 devient 255, le fond 0 ; l'anticrénelage, les masques, découpes et
évidements résolus par librsvg gardent leurs proportions. L'encodeur PNG est écrit ici (zlib de la
bibliothèque standard, filtres choisis par ligne, aucun bloc facultatif) pour que les octets ne
dépendent que des versions épinglées dans `versions.json`.

Le script refuse de tourner si une version épinglée diffère. Il n'efface jamais de fichier : un PNG
présent dans le dossier de sortie sans entrée correspondante est signalé et bloque l'écriture.

Usage (toujours avec `python -I`, chemins en arguments) :

    python -I scripts/pictograms/generate.py --source <racine fluentui-emoji> --revision <sha 40> \
        --png-dir public/pictograms --manifest src/pictograms/manifest.json \
        [--rapport <fichier.json>] [--atlas <dossier>] [--verifier] [--cles k1,k2] [--fixer-versions]

`--verifier` recalcule tout sans rien écrire dans le dépôt et signale chaque différence d'octets.
`--cles` limite le traitement à quelques clés (essai court) : seuls ces PNG sont écrits, le
manifeste n'est pas touché. `--fixer-versions` renseigne les versions encore vides de
`versions.json` avec celles du poste, sans jamais remplacer une valeur déjà épinglée.
`--comparer-a <dossier>` compare les pixels décodés à ceux d'une génération antérieure (mêmes noms
`picto-<clé>.png`), pour expliquer les différences de rendu d'une mise à jour.

Avant de régénérer, vérifier à la main que le clone fluentui-emoji est au commit passé en
`--revision` et que sa copie de travail est propre (`git -C <source> rev-parse HEAD`,
`git -C <source> status --porcelain` vide) : le script ne le vérifie pas lui-même.
"""
import argparse
import hashlib
import io
import json
import os
import re
import statistics
import struct
import sys
import time
import zlib
from pathlib import Path

import gi

gi.require_version('Rsvg', '2.0')
from gi.repository import Rsvg  # noqa: E402
import cairo  # noqa: E402
import numpy as np  # noqa: E402
import PIL  # noqa: E402
from PIL import Image, ImageDraw, ImageFont  # noqa: E402

W, H = 320, 240
CADRE = 200
GRIS_HC = 0x21  # remplissage #212121 des SVG High Contrast ; inversé, il vaut 222 avant étirement
SEUIL = 128
NOMBRE_ATTENDU = 1595
GROUPES = {  # ordre Unicode des groupes ; identifiant ASCII stable
    'Smileys & Emotion': 'smileys-emotion',
    'People & Body': 'people-body',
    'Animals & Nature': 'animals-nature',
    'Food & Drink': 'food-drink',
    'Travel & Places': 'travel-places',
    'Activities': 'activities',
    'Objects': 'objects',
    'Symbols': 'symbols',
    'Flags': 'flags',
}
ORDRE_GROUPES = list(GROUPES.values())
CLE_RE = re.compile(r'^[0-9a-f]{4,6}(-[0-9a-f]{4,6})*$')
POINT_RE = re.compile(r'^[0-9a-f]{4,6}$')

# Seuils des contrôles : ils signalent, ils ne retirent rien.
QUASI_VIDE = 0.03  # part claire du cadre 200 × 200
QUASI_PLEIN = 0.80
PETIT_COTE = 120  # plus grand côté de la boîte englobante, en px
DECENTRAGE = 16  # écart du centre de la boîte au centre de l'image, en px
OUVERTURE_MINUSCULE = 4  # aire en px d'une contreforme fermée jugée presque bouchée
APLAT_BOITE = 0.75  # part claire de la boîte englobante au-delà de laquelle le dessin est un aplat
APLAT_CADRE = 0.50  # et taille minimale de cette boîte rapportée au cadre
TRANSPARENCE = 0.35  # part des pixels dessinés à alpha intermédiaire (32..223)
GRIS = 0.35  # part des pixels allumés à niveau intermédiaire (32..223)
INVERSION = 0.01  # part des pixels allumés où l'alpha source est sous le seuil

ICI = Path(__file__).resolve().parent


# --------------------------------------------------------------------------- versions

def versions_poste():
    return {
        'python': '.'.join(str(x) for x in sys.version_info[:3]),
        'librsvg': f'{Rsvg.MAJOR_VERSION}.{Rsvg.MINOR_VERSION}.{Rsvg.MICRO_VERSION}',
        'cairo': cairo.cairo_version_string(),
        'pycairo': cairo.version,
        'pygobject': gi.__version__,
        'numpy': np.__version__,
        'pillow': PIL.__version__,
        'zlib': zlib.ZLIB_RUNTIME_VERSION,
    }


def controler_versions(fichier, fixer):
    epinglees = json.loads(fichier.read_text(encoding='utf-8'))
    poste = versions_poste()
    ecarts, vides = [], []
    for nom, valeur in poste.items():
        attendu = epinglees.get(nom)
        if attendu is None:
            vides.append(nom)
        elif attendu != valeur:
            ecarts.append(f'{nom} : épinglé {attendu}, poste {valeur}')
    inconnues = sorted(set(epinglees) - set(poste))
    if inconnues:
        ecarts.append(f'versions inconnues du script : {", ".join(inconnues)}')
    if ecarts:
        raise SystemExit('Versions différentes de versions.json :\n  ' + '\n  '.join(ecarts))
    if vides:
        if not fixer:
            raise SystemExit(f'Versions non épinglées ({", ".join(vides)}) : relancer avec --fixer-versions.')
        for nom in vides:
            epinglees[nom] = poste[nom]
        fichier.write_text(json.dumps(epinglees, indent=2, sort_keys=True) + '\n', encoding='utf-8')
    return {k: epinglees[k] for k in sorted(epinglees)}


# --------------------------------------------------------------------------- inventaire

def cle_de(unicode_meta):
    points = unicode_meta.strip().lower().split()
    if not points or not all(POINT_RE.match(p) for p in points):
        return None
    return '-'.join(points)


def inventaire(racine):
    """Liste les dessins ; renvoie (entrées, erreurs bloquantes, remarques)."""
    assets = racine / 'assets'
    entrees, erreurs, remarques = [], [], []
    if not assets.is_dir():
        raise SystemExit(f'dossier assets introuvable sous la source : {racine}')
    for dossier in sorted(p for p in assets.iterdir() if p.is_dir()):
        nom = dossier.name
        meta_f = dossier / 'metadata.json'
        if not meta_f.is_file():
            erreurs.append({'type': 'metadata_absente', 'dossier': nom})
            continue
        meta = json.loads(meta_f.read_text(encoding='utf-8'))
        svgs = sorted(dossier.glob('**/High Contrast/*.svg'))
        if len(svgs) != 1:
            erreurs.append({'type': 'svg_high_contrast', 'dossier': nom, 'nombre': len(svgs)})
            continue
        cle = cle_de(meta.get('unicode', ''))
        if cle is None:
            erreurs.append({'type': 'unicode_invalide', 'dossier': nom, 'unicode': meta.get('unicode')})
            continue
        groupe = GROUPES.get(meta.get('group'))
        if groupe is None:
            erreurs.append({'type': 'groupe_inconnu', 'dossier': nom, 'groupe': meta.get('group')})
            continue
        sequence = ''.join(chr(int(p, 16)) for p in cle.split('-'))
        glyphe = meta.get('glyph', '')
        if glyphe != sequence:
            remarques.append({'type': 'glyphe_different_de_la_cle', 'cle': cle,
                              'sans_fe0f_egal': glyphe.replace('\ufe0f', '') == sequence.replace('\ufe0f', '')})
        entrees.append({
            'cle': cle,
            'groupe': groupe,
            'source': svgs[0].relative_to(racine).as_posix(),
            'chemin': svgs[0],
            'nom_cldr': meta.get('cldr', ''),
            'ordre': (ORDRE_GROUPES.index(groupe), tuple(int(p, 16) for p in cle.split('-'))),
        })
    vues = {}
    for e in entrees:
        vues.setdefault(e['cle'], []).append(e['source'])
    for cle, sources in sorted(vues.items()):
        if len(sources) > 1:
            erreurs.append({'type': 'cle_dupliquee', 'cle': cle, 'sources': sources})
    entrees.sort(key=lambda e: e['ordre'])
    return entrees, erreurs, remarques


# --------------------------------------------------------------------------- rendu

def rendre(chemin):
    """Renvoie (niveaux uint8 H×W, alpha uint8 H×W, proportions intrinsèques)."""
    handle = Rsvg.Handle.new_from_file(str(chemin))
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)
    cr = cairo.Context(surf)
    vp = Rsvg.Rectangle()
    vp.x, vp.y, vp.width, vp.height = (W - CADRE) / 2, (H - CADRE) / 2, CADRE, CADRE
    if not handle.render_document(cr, vp):
        raise RuntimeError('rendu refusé par librsvg')
    surf.flush()
    buf = np.frombuffer(surf.get_data(), np.uint8).reshape(H, surf.get_stride() // 4, 4)[:, :W]
    b, g, r, a = (buf[..., i].astype(np.float64) for i in range(4))  # BGRA prémultiplié
    sur_blanc = np.stack([r, g, b], -1) + (255 - a)[..., None]
    lum = 0.2126 * sur_blanc[..., 0] + 0.7152 * sur_blanc[..., 1] + 0.0722 * sur_blanc[..., 2]
    niveaux = np.clip(np.rint((255 - lum) * 255 / (255 - GRIS_HC)), 0, 255).astype(np.uint8)
    ok, iw, ih = handle.get_intrinsic_size_in_pixels()
    return niveaux, a.astype(np.uint8), (float(iw), float(ih)) if ok else None


# --------------------------------------------------------------------------- PNG

def _filtrer(brut, bpp=3):
    """Filtre PNG choisi par ligne (somme des valeurs signées minimale), entièrement déterministe."""
    x = brut.astype(np.int16)
    a = np.zeros_like(x); a[:, bpp:] = x[:, :-bpp]
    b = np.zeros_like(x); b[1:, :] = x[:-1, :]
    c = np.zeros_like(x); c[1:, bpp:] = x[:-1, :-bpp]
    p = a + b - c
    pa, pb, pc = np.abs(p - a), np.abs(p - b), np.abs(p - c)
    paeth = np.where((pa <= pb) & (pa <= pc), a, np.where(pb <= pc, b, c))
    candidats = np.stack([x, x - a, x - b, x - (a + b) // 2, x - paeth]) & 0xFF  # 5 × H × L
    signe = np.where(candidats > 127, 256 - candidats, candidats).sum(axis=2)  # 5 × H
    choix = signe.argmin(axis=0)
    lignes = candidats[choix, np.arange(brut.shape[0])].astype(np.uint8)
    return np.concatenate([choix.astype(np.uint8)[:, None], lignes], axis=1).tobytes()


def _bloc(type_, donnees):
    return (struct.pack('>I', len(donnees)) + type_ + donnees
            + struct.pack('>I', zlib.crc32(type_ + donnees) & 0xFFFFFFFF))


def encoder_png(niveaux):
    rgb = np.repeat(niveaux[..., None], 3, axis=2).reshape(H, W * 3)
    ihdr = struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0)  # 8 bits, RGB, sans entrelacement
    return (b'\x89PNG\r\n\x1a\n' + _bloc(b'IHDR', ihdr)
            + _bloc(b'IDAT', zlib.compress(_filtrer(rgb), 9)) + _bloc(b'IEND', b''))


def relire_png(octets, niveaux):
    """Décode le PNG par Pillow et vérifie format, absence de transparence et pixels."""
    with Image.open(io.BytesIO(octets)) as im:
        defauts = []
        if im.format != 'PNG' or im.mode != 'RGB' or im.size != (W, H):
            defauts.append(f'{im.format} {im.mode} {im.size}')
        if 'transparency' in im.info:
            defauts.append('transparence déclarée')
        pix = np.asarray(im.convert('RGB'))
    attendu = np.repeat(niveaux[..., None], 3, axis=2)
    if pix.shape != attendu.shape or not np.array_equal(pix, attendu):
        defauts.append('pixels décodés différents')
    return defauts


# --------------------------------------------------------------------------- contrôles

def _voisins(m):
    n = np.zeros_like(m)
    n[1:, :] |= m[:-1, :]
    n[:-1, :] |= m[1:, :]
    n[:, 1:] |= m[:, :-1]
    n[:, :-1] |= m[:, 1:]
    return n


def contreformes(allume):
    """Aires des zones sombres entièrement entourées de clair (4-connexité)."""
    sombre = ~allume
    bord = np.zeros_like(sombre)
    bord[0, :] = bord[-1, :] = bord[:, 0] = bord[:, -1] = True
    dehors = sombre & bord
    while True:
        suite = dehors | (_voisins(dehors) & sombre)
        if np.array_equal(suite, dehors):
            break
        dehors = suite
    trous = sombre & ~dehors
    if not trous.any():
        return []
    grand = np.int32(W * H + 1)
    lab = np.where(trous, np.arange(W * H, dtype=np.int32).reshape(H, W), grand)
    while True:
        m = lab.copy()
        m[1:, :] = np.minimum(m[1:, :], lab[:-1, :])
        m[:-1, :] = np.minimum(m[:-1, :], lab[1:, :])
        m[:, 1:] = np.minimum(m[:, 1:], lab[:, :-1])
        m[:, :-1] = np.minimum(m[:, :-1], lab[:, 1:])
        m = np.where(trous, m, grand)
        if np.array_equal(m, lab):
            break
        lab = m
    _, aires = np.unique(lab[trous], return_counts=True)
    return sorted(int(x) for x in aires)


def segments(allume):
    """Longueurs des segments clairs continus sur les lignes et les colonnes."""
    out = []
    for plan in (allume, allume.T):
        p = np.pad(plan.astype(np.int8), ((0, 0), (1, 1)))
        d = np.diff(p, axis=1)
        debuts = np.nonzero(d == 1)
        fins = np.nonzero(d == -1)
        out.append(fins[1] - debuts[1])
    return np.concatenate(out)


def mesurer(niveaux, alpha, proportions):
    allume = niveaux >= SEUIL
    n = int(allume.sum())
    cadre = CADRE * CADRE
    m = {'part_claire_image_pct': round(100 * n / (W * H), 2), 'part_claire_cadre': round(n / cadre, 4)}
    anomalies = []
    if n == 0:
        anomalies.append('vide')
        m['boite'] = None
        return m, anomalies
    ys, xs = np.nonzero(allume)
    x0, y0, x1, y1 = int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())
    bw, bh = x1 - x0 + 1, y1 - y0 + 1
    seg = segments(allume)
    trous = contreformes(allume)
    dessine = alpha >= SEUIL
    alpha_mi = int(((alpha >= 32) & (alpha <= 223)).sum())
    gris = int(((niveaux >= 32) & (niveaux <= 223)).sum())
    m.update({
        'boite': [x0, y0, x1, y1],
        'segment_median_px': float(statistics.median(seg.tolist())),
        'contreformes': len(trous),
        'contreformes_minuscules': sum(1 for a in trous if a <= OUVERTURE_MINUSCULE),
        'part_alpha_intermediaire': round(alpha_mi / max(1, int(dessine.sum())), 4),
        'part_gris': round(gris / n, 4),
        'part_claire_boite': round(n / (bw * bh), 4),
        'evidements_clairs_px': int((dessine & ~allume).sum()),
        'proportions': None if proportions is None else list(proportions),
    })
    if n / cadre < QUASI_VIDE:
        anomalies.append('quasi_vide')
    if n / cadre > QUASI_PLEIN:
        anomalies.append('quasi_plein')
    if x0 == 0 or y0 == 0 or x1 == W - 1 or y1 == H - 1:
        anomalies.append('bord_touche')
    c0, c1 = (W - CADRE) // 2, (H - CADRE) // 2
    if x0 < c0 or y0 < c1 or x1 > c0 + CADRE - 1 or y1 > c1 + CADRE - 1:
        anomalies.append('hors_cadre')
    if max(bw, bh) < PETIT_COTE:
        anomalies.append('petit')
    if abs((x0 + x1) / 2 - (W - 1) / 2) > DECENTRAGE or abs((y0 + y1) / 2 - (H - 1) / 2) > DECENTRAGE:
        anomalies.append('decentre')
    if proportions is not None and abs(proportions[0] - proportions[1]) > 1e-6:
        anomalies.append('proportions')
    if m['part_claire_boite'] > APLAT_BOITE and bw * bh > APLAT_CADRE * cadre:
        anomalies.append('aplat_inverse')
    if m['part_alpha_intermediaire'] > TRANSPARENCE:
        anomalies.append('transparence_partielle')
    if m['part_gris'] > GRIS:
        anomalies.append('gris_etendu')
    if m['contreformes_minuscules']:
        anomalies.append('ouverture_minuscule')
    # Un liseré noir semi-transparent peut dépasser 128 après l'étirement 255/222 : quelques pixels
    # sont normaux, une part notable de clair hors du dessin signalerait une inversion.
    m['clair_hors_dessin_px'] = int((~dessine & allume).sum())
    if m['clair_hors_dessin_px'] > INVERSION * n:
        anomalies.append('clair_hors_dessin')
    return m, anomalies


# --------------------------------------------------------------------------- atlas

def _police():
    # Police intégrée à Pillow, aucune police système ; elle n'a pas d'accents : titres en ASCII.
    return ImageFont.load_default()


def _feuille(cases, titre, tw, th, colonnes, chemin):
    """cases : liste de (index, niveaux, marque) ; écrit une feuille avec repère d'index."""
    police = _police()
    lab, gap, entete = 12, 2, 16
    lignes = -(-len(cases) // colonnes)
    cw, ch = tw + gap, th + lab + gap
    img = Image.new('RGB', (colonnes * cw + gap, entete + lignes * ch + gap), (48, 48, 48))
    d = ImageDraw.Draw(img)
    d.text((4, 2), titre, fill=(255, 255, 255), font=police)
    for i, (index, niveaux, marque) in enumerate(cases):
        x, y = gap + (i % colonnes) * cw, entete + (i // colonnes) * ch
        vignette = Image.fromarray(niveaux).resize((tw, th), Image.LANCZOS).convert('RGB')
        img.paste(vignette, (x, y))
        d.text((x + 1, y + th), str(index), fill=(255, 205, 0), font=police)
        if marque:
            d.rectangle((x + tw - 6, y + th + 3, x + tw - 1, y + th + 8), fill=(230, 60, 60))
    img.save(chemin, optimize=True)


def ecrire_atlas(dossier, entrees, rendus, anomalies, collisions):
    dossier.mkdir(parents=True, exist_ok=True)
    par_page, colonnes = 200, 20
    pages = []
    for gi_, groupe in enumerate(ORDRE_GROUPES, 1):
        membres = [e for e in entrees if e['groupe'] == groupe]
        for p in range(0, len(membres), par_page):
            lot = membres[p:p + par_page]
            nom = f'{gi_:02d}-{groupe}-{p // par_page + 1}.png'
            titre = f'{groupe}  {lot[0]["index"]}-{lot[-1]["index"]}  ({len(membres)} dans le groupe)'
            _feuille([(e['index'], rendus[e['cle']], bool(anomalies.get(e['cle']))) for e in lot],
                     titre, 64, 48, colonnes, dossier / nom)
            pages.append(nom)
    index_de = {e['cle']: e['index'] for e in entrees}
    par_type = {}
    for cle, types in anomalies.items():
        for t in types:
            par_type.setdefault(t, []).append(cle)
    for t, cles in sorted(par_type.items()):
        cles.sort(key=index_de.get)
        for p in range(0, len(cles), 120):
            nom = f'90-anomalie-{t}-{p // 120 + 1}.png'
            _feuille([(index_de[c], rendus[c], False) for c in cles[p:p + 120]],
                     f'anomalie {t} : {len(cles)}', 96, 72, 12, dossier / nom)
            pages.append(nom)
    for t, groupes in sorted(collisions.items()):
        cases = []
        for g in groupes:
            cases += [(index_de[c], rendus[c], False) for c in sorted(g, key=index_de.get)]
        if cases:
            nom = f'95-collision-{t}.png'
            _feuille(cases, f'collision {t} : {len(groupes)} groupes (cases consecutives)', 96, 72, 12,
                     dossier / nom)
            pages.append(nom)
    index = [{'index': e['index'], 'cle': e['cle'], 'groupe': e['groupe'], 'nom_cldr': e['nom_cldr'],
              'source': e['source'], 'anomalies': anomalies.get(e['cle'], [])} for e in entrees]
    (dossier / 'index.json').write_text(json.dumps({'pages': pages, 'dessins': index}, ensure_ascii=False,
                                                   indent=1) + '\n', encoding='utf-8')
    return pages


# --------------------------------------------------------------------------- programme

def ecrire_si_change(chemin, octets):
    if chemin.is_file() and chemin.read_bytes() == octets:
        return False
    tmp = chemin.with_name(f'.{chemin.name}.tmp')
    tmp.write_bytes(octets)
    os.replace(tmp, chemin)
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--source', required=True, type=Path, help='racine fluentui-emoji contenant assets/')
    ap.add_argument('--revision', required=True, help='commit de la source (40 caractères hexadécimaux)')
    ap.add_argument('--png-dir', required=True, type=Path)
    ap.add_argument('--manifest', required=True, type=Path)
    ap.add_argument('--versions', type=Path, default=ICI / 'versions.json')
    ap.add_argument('--rapport', type=Path)
    ap.add_argument('--atlas', type=Path)
    ap.add_argument('--verifier', action='store_true')
    ap.add_argument('--cles', help='essai court : clés séparées par des virgules')
    ap.add_argument('--fixer-versions', action='store_true')
    ap.add_argument('--comparer-a', type=Path,
                    help='dossier de PNG picto-<clé>.png d’une génération antérieure : pixels décodés comparés')
    args = ap.parse_args()

    if not re.fullmatch(r'[0-9a-f]{40}', args.revision):
        raise SystemExit('--revision doit être un identifiant de commit complet en minuscules')
    if args.verifier and args.fixer_versions:
        raise SystemExit('--verifier n’écrit rien : --fixer-versions est refusé avec lui')
    versions = controler_versions(args.versions, args.fixer_versions)
    debut = time.monotonic()
    entrees, erreurs, remarques = inventaire(args.source)
    complet = args.cles is None
    if not complet:
        voulues = [c.strip() for c in args.cles.split(',') if c.strip()]
        connues = {e['cle'] for e in entrees}
        absentes = [c for c in voulues if c not in connues]
        if absentes:
            raise SystemExit(f'clés inconnues : {", ".join(absentes)}')
        entrees = [e for e in entrees if e['cle'] in voulues]
    elif len(entrees) != NOMBRE_ATTENDU:
        erreurs.append({'type': 'nombre_de_dessins', 'attendu': NOMBRE_ATTENDU, 'trouve': len(entrees)})
    for i, e in enumerate(entrees, 1):
        e['index'] = i
        e['fichier'] = f'picto-{e["cle"]}.png'
        if not CLE_RE.match(e['cle']):
            erreurs.append({'type': 'cle_non_ascii', 'cle': e['cle']})

    # Fichiers étrangers ou orphelins dans le dossier de sortie : jamais effacés, toujours bloquants.
    prevus = {e['fichier'] for e in entrees}
    if complet and args.png_dir.is_dir():
        for f in sorted(args.png_dir.iterdir()):
            if f.name not in prevus:
                erreurs.append({'type': 'fichier_orphelin', 'fichier': f.name})
    if erreurs:
        print(json.dumps({'erreurs': erreurs}, ensure_ascii=False, indent=1))
        raise SystemExit('Inventaire bloquant : rien n’a été écrit.')

    if not args.verifier:
        args.png_dir.mkdir(parents=True, exist_ok=True)
    rendus, anomalies, mesures, differences = {}, {}, {}, []
    ecrits = inchanges = 0
    poids = 0
    comparaison = {'identiques': 0, 'differents': [], 'absents': []}
    for e in entrees:
        try:
            niveaux, alpha, proportions = rendre(e['chemin'])
        except Exception as exc:  # un rendu refusé est une erreur bloquante nommée
            erreurs.append({'type': 'rendu', 'cle': e['cle'], 'detail': str(exc)})
            continue
        octets = encoder_png(niveaux)
        defauts = relire_png(octets, niveaux)
        if defauts:
            erreurs.append({'type': 'png_relu', 'cle': e['cle'], 'defauts': defauts})
        e['sha256'] = hashlib.sha256(octets).hexdigest()
        e['source_sha256'] = hashlib.sha256(e['chemin'].read_bytes()).hexdigest()
        e['silhouette'] = hashlib.sha256(np.packbits(niveaux >= SEUIL).tobytes()).hexdigest()
        poids += len(octets)
        cible = args.png_dir / e['fichier']
        if args.verifier:
            if not cible.is_file():
                differences.append({'cle': e['cle'], 'png': 'absent'})
            elif cible.read_bytes() != octets:
                differences.append({'cle': e['cle'], 'png': 'octets différents'})
        elif ecrire_si_change(cible, octets):
            ecrits += 1
        else:
            inchanges += 1
        if args.comparer_a:
            ancien = args.comparer_a / e['fichier']
            if not ancien.is_file():
                comparaison['absents'].append(e['cle'])
            else:
                with Image.open(ancien) as im:
                    pix = np.asarray(im.convert('RGB'))
                attendu = np.repeat(niveaux[..., None], 3, axis=2)
                if pix.shape != attendu.shape:
                    comparaison['differents'].append({'cle': e['cle'], 'taille': list(pix.shape)})
                else:
                    ecart = int((pix != attendu).any(axis=2).sum())
                    if ecart:
                        comparaison['differents'].append({'cle': e['cle'], 'pixels': ecart})
                    else:
                        comparaison['identiques'] += 1
        rendus[e['cle']] = niveaux
        mesures[e['cle']], a = mesurer(niveaux, alpha, proportions)
        if a:
            anomalies[e['cle']] = a

    collisions = {'rendu_identique': [], 'silhouette_identique': []}
    for champ, nom in (('sha256', 'rendu_identique'), ('silhouette', 'silhouette_identique')):
        par = {}
        for e in entrees:
            if champ in e:
                par.setdefault(e[champ], []).append(e['cle'])
        collisions[nom] = [sorted(v) for _, v in sorted(par.items()) if len(v) > 1]
    deja = {tuple(g) for g in collisions['rendu_identique']}
    collisions['silhouette_identique'] = [g for g in collisions['silhouette_identique'] if tuple(g) not in deja]

    manifeste = {
        'format': 1,
        'source': {'projet': 'microsoft/fluentui-emoji', 'revision': args.revision, 'licence': 'MIT',
                   'style': 'High Contrast'},
        'rendu': {
            'image': [W, H], 'cadre': CADRE, 'fond': 'noir',
            'conversion': 'composition sur blanc, luminance Rec. 709 inversée, x 255/222, arrondie et saturée',
            'png': 'RGB 8 bits opaque, sans bloc facultatif, zlib niveau 9, filtre par ligne',
            'versions': versions,
        },
        'nombre': len(entrees),
        'pictogrammes': {e['cle']: {'groupe': e['groupe'], 'source': e['source'], 'fichier': e['fichier'],
                                    'sha256': e['sha256'], 'source_sha256': e['source_sha256']}
                         for e in entrees if 'sha256' in e},
    }
    texte = json.dumps(manifeste, ensure_ascii=True, indent=1, sort_keys=True) + '\n'
    manifeste_ok = None
    if complet and not erreurs:
        if args.verifier:
            manifeste_ok = args.manifest.is_file() and args.manifest.read_text(encoding='utf-8') == texte
            if not manifeste_ok:
                differences.append({'manifeste': 'absent ou différent'})
        else:
            args.manifest.parent.mkdir(parents=True, exist_ok=True)
            ecrire_si_change(args.manifest, texte.encode('utf-8'))
            manifeste_ok = True

    par_groupe = {g: sum(1 for e in entrees if e['groupe'] == g) for g in ORDRE_GROUPES}
    par_anomalie = {}
    for cle, types in anomalies.items():
        for t in types:
            par_anomalie.setdefault(t, []).append(cle)
    parts = [m['part_claire_image_pct'] for m in mesures.values()]
    segs = [m['segment_median_px'] for m in mesures.values() if 'segment_median_px' in m]
    rapport = {
        'mode': 'verification' if args.verifier else ('essai' if not complet else 'generation'),
        'duree_s': round(time.monotonic() - debut, 1),
        'versions': versions,
        'nombre': len(entrees),
        'par_groupe': par_groupe,
        'png': {'ecrits': ecrits, 'inchanges': inchanges, 'poids_total_octets': poids},
        'manifeste_ecrit_ou_conforme': manifeste_ok,
        'erreurs': erreurs,
        'differences': differences,
        'collisions': {k: {'groupes': len(v), 'detail': v} for k, v in collisions.items()},
        'anomalies': {t: {'nombre': len(c), 'cles': c} for t, c in sorted(par_anomalie.items())},
        'remarques': {'glyphe_different_de_la_cle': len(remarques),
                      'dont_ecart_hors_fe0f': [r['cle'] for r in remarques if not r['sans_fe0f_egal']]},
        'synthese': {
            'part_claire_mediane_pct': statistics.median(parts) if parts else None,
            'segment_median_px': statistics.median(segs) if segs else None,
        },
        'seuils': {'quasi_vide': QUASI_VIDE, 'quasi_plein': QUASI_PLEIN, 'petit_cote': PETIT_COTE,
                   'decentrage': DECENTRAGE, 'ouverture_minuscule': OUVERTURE_MINUSCULE,
                   'aplat_boite': APLAT_BOITE, 'aplat_cadre': APLAT_CADRE, 'transparence': TRANSPARENCE,
                   'gris': GRIS, 'inversion': INVERSION},
        'mesures': mesures,
    }
    if args.comparer_a:
        rapport['comparaison'] = comparaison
    if args.atlas:
        rapport['atlas'] = ecrire_atlas(args.atlas, entrees, rendus, anomalies, collisions)
    if args.rapport:
        args.rapport.parent.mkdir(parents=True, exist_ok=True)
        args.rapport.write_text(json.dumps(rapport, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    resume = {k: rapport[k] for k in ('mode', 'duree_s', 'nombre', 'par_groupe', 'png',
                                       'manifeste_ecrit_ou_conforme', 'synthese')}
    resume['erreurs'] = len(erreurs)
    resume['differences'] = len(differences)
    resume['collisions'] = {k: len(v) for k, v in collisions.items()}
    resume['anomalies'] = {t: len(c) for t, c in sorted(par_anomalie.items())}
    if args.comparer_a:
        resume['comparaison'] = {'identiques': comparaison['identiques'],
                                 'differents': len(comparaison['differents']),
                                 'absents': len(comparaison['absents'])}
    print(json.dumps(resume, ensure_ascii=False))
    if erreurs or differences:
        sys.exit(1)


if __name__ == '__main__':
    main()
