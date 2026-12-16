# Oracle des sons et banc apparié

Cet outil enregistre ce que l'application produit aujourd'hui pour chaque son et chaque consommateur (octets des membres audio, avis, refus, mesures), puis compare deux enregistrements. Il mesure aussi temps, mémoire et latence d'annulation, par paires alternées, entre deux binaires de test.

Le harnais Rust est dans `src-tauri/src/sound_oracle/` (tests `#[cfg(test)]`, aucun crochet dans le code de production). Le pilote est `run.mjs`. Rien n'est commité de ce que l'outil produit : corpus, témoins générés, captures, binaire de référence restent hors dépôt.

## Commandes

```powershell
# Fumée : instrumentation de bout en bout sur 3 entrées, binaire de debug, moins de 5 min (cache de compilation chaud)
node bench/sound-oracle/run.mjs --smoke

# Campagne complète (release) : build, témoins, captures, rejeu, constats, bruit, mémoire, annulation, rapport.
# --sample (liste des sons du corpus) est obligatoire avec --corpus ; --pack donne des packs réels
# (envoi du catalogue, vérificateur), répétable.
node bench/sound-oracle/run.mjs --corpus <dossier du corpus> --sample <liste.json> [--pack nom=<pack.zip>]...

# Une étape, ou rejouer une étape faite ou échouée
node bench/sound-oracle/run.mjs --only capture:menus
node bench/sound-oracle/run.mjs --redo capture:menus

# Banc d'un changement : le binaire de référence (A, dans <oracle>/bin) contre le binaire modifié (B)
node bench/sound-oracle/run.mjs --binary-b <binaire de test modifié> --only bench:menus

# Oracle distinct préparé avec le binaire release modifié, même binaire des deux côtés.
# Bruit sans sommes, puis sommes inactives/actives (+2 %, IC 95 %, 10 à 30 paires, froid et chaud).
node bench/sound-oracle/run.mjs --oracle <oracle-modifié> --only bench:mono-bruit-25min
node bench/sound-oracle/run.mjs --oracle <oracle-modifié> --only bench:mono-25min

# Même porte à 2 % sur une source mono de 4 min, après son bruit préalable.
node bench/sound-oracle/run.mjs --oracle <oracle-modifié> --only bench:mono-bruit-4min
node bench/sound-oracle/run.mjs --oracle <oracle-modifié> --only bench:mono-4min

# Annulation d'un changement : porte de `cancel` (4 min), puis `cancel-long` (25 min, B seul)
node bench/sound-oracle/run.mjs --binary-b <binaire de test modifié> --redo cancel
node bench/sound-oracle/run.mjs --binary-b <binaire de test modifié> --only cancel-long
```

La racine de l'oracle est `~/story-studio-bench/sound-oracle/<os>-<arch>` (`windows-x86_64`, `linux-x86_64`, `macos-arm64`) ; `--oracle <dossier>` la change. Les preuves et `state.json` d'une campagne sont dans `<oracle>/run/<campagne>` (`release`, `debug`, `smoke-debug`).

Options utiles : `--reference <oracle ou witness-fingerprints.json>` (`setup` d'un oracle neuf échoue, en nommant les témoins, si une empreinte de témoin diffère de celle de la référence ; les témoins encodés par ffmpeg sont reproductibles au bit, `bitexact`), `--ffmpeg <chemin>`, `--rayon <n>` (largeur du pool, 4 par défaut, notée dans `env.json`), `--max-load <pourcent>` (charge CPU au-delà de laquelle une étape de temps refuse de partir), `--min-pairs` / `--max-pairs` (10 et 30), `--period <ms>` (période d'échantillonnage de la mémoire), `--project nom=<fichier.mbah>`, `--remap de=vers`, `--timeout-scale <x>` (multiplie les délais par étape et par processus), `--memory-pairs <n>` (paires de la mesure mémoire, 3 par défaut), `--with-toudou` (ajoute la charge du grand projet au banc de temps).

## Étapes

| Étape | Contenu | Délai |
|---|---|---|
| `build` | `cargo test --lib --no-run`, copie du binaire dans `bin/` avec son empreinte | 30 min |
| `setup` | ffmpeg, OS, racines, témoins générés, `inputs.json`, `env.json`, empreintes de témoins stables | 5 min |
| `smoke` | 3 entrées × toutes les routes, contrôle du format et des fuites de chemin | 5 min |
| `probes` | `astats` d'une branche d'`asplit` contre la commande seule ; `-xerror` sur sortie `null` à branches contre `s16le` | 10 min |
| `capture:<route>` | une étape par route : `menus`, `simple`, `graphe`, `agregat`, `envoi-catalogue`, `envoi-projet`, `pastille`, `verificateur` | 30 à 45 min |
| `checker-constat` | « tout corriger » puis 3 réouvertures du MP3 écrit, chacune dans un processus neuf | 30 min |
| `replay` | seconde capture complète comparée à la première : 0 écart exigé ; invalidé quand une capture est rejouée | somme des captures |
| `noise:<charge>` | essai ancien/ancien (A = B) par paires ABBA, froid puis chaud | 20 min par charge |
| `bench:<charge>` | même banc, avec `--binary-b` ; une **paire de routes** (`bench:analyse-4min`, `bench:analyse-25min`, `bench:analyse-surcout-4min`) se juge toujours, sans `--binary-b`, B contre A d'un même binaire | 20 min par charge (45 pour le 25 min) |
| `memory` | pic du binaire et de ses ffmpeg, A et B alternés (au moins 3 paires) sur le son de 25 min en `menus` et en `graphe`, et sur Toudou ; écart des pics contre 64 Mo | 90 min |
| `cancel` | latence d'annulation des générateurs (4 min, délai 1 500 ms, 5 essais par route : menus, simple, graphe), sur A et sur B. Sans `--binary-b` : référence informative. Avec `--binary-b` : porte du côté B, par route (chaque essai annulé avec le code d'annulation de sa route : `GENERATION_CANCELLED` en menus et Simplifié, `export-cancelled` en graphe, tout autre refus manque ; `latencyMs` < 500 ms ; un ffmpeg vu après la demande, `ffmpegSeenAfterRequest` ; `goneMs` < 500 ms à la période de relevé près, l'essai manquant si cette période dépasse 200 ms ; `tempEntriesLeft` = 0 et retour + effacement <= 500 ms). `SOUND_ORACLE_ROLE=story` est sans effet en graphe. Les résultats de `memory` et de `cancel` notent `binaryB`, repris par `resultats.json` : un `--only` à la place d'un `--redo` sur l'état copié de la référence se voit ; A reste informatif | 30 min |
| `cancel-long` | **n'existe qu'avec `--binary-b`**, hors fumée. B seul, sur le 25 min (`t:long-25min-stereo-48k`), annulation 1 500 ms après le début, donc en plein ffmpeg, 3 essais par route (menus, simple, graphe), mêmes seuils que `cancel` côté B | 30 min |
| `memory-analyse` | pic de l'arbre (app + ffmpeg) de la route `analyse` (B) contre `analyse-avant` (A), même binaire, sur le son de 25 min ; écart des pics contre 64 Mo | 60 min |
| `cancel-analyse` | annulation de la route `analyse` sur le 25 min : 10 essais, t0 = annulation posée 100 ms après l'événement « décodage commencé » ; les 10 essais doivent rapporter leur ligne (un essai muet manque la porte), chacun refusé avec `ORACLE_ANALYSIS_CANCELLED` (un autre refus n'est pas une annulation), retour sous 500 ms, aucun ffmpeg restant | 30 min |
| `report` | résumé (toujours rejoué) | 1 min |

Une relance saute les étapes faites et les étapes échouées. Une étape échouée ne se rejoue que par `--redo <étape>`, et la fin de course liste ces commandes. Un prérequis échoué bloque ses dépendants. Le délai d'une étape tue aussi ses processus enfants. Code de sortie 2 : étape échouée, critère manqué ou indécis, ou blocage.

La liste des étapes ne dépend d'aucun fichier produit par une étape. Les charges du banc (« mon-projet », un pack donné par `--pack`) sont décidées au lancement ; leur présence dans `inputs.json` est vérifiée quand l'étape démarre, et une charge absente fait échouer l'étape au lieu de la sauter.

## Paire de routes d'un même binaire

Le banc ci-dessus alterne deux **binaires**. Une charge `{ routes: [A, B], input }` alterne deux **chemins** d'un même binaire (le binaire de référence de `<oracle>/bin`) : A = `routes[0]`, B = `routes[1]`, avec les mêmes paires ABBA, les mêmes seuils (+3 %, +20 ms pour les charges courtes) et le même verdict que le banc de deux binaires. La mémoire accepte la même paire. Les routes de banc ne font pas partie de la capture (`ROUTES`) : une capture comparable à une référence ne les contient pas.

| Route | Chemin |
|---|---|
| `analyse` | passe A avec enveloppe (un décodage ffmpeg, validation, écrêtage, informations de flux), puis passe B (EBU R128) sur le rabattement seul |
| `analyse-avant` | la même information par les commandes d'aujourd'hui en séquence : validation du graphe (mêmes arguments que `decode_probe`), `measure_edge_envelope`, commande d'écrêtage du vérificateur, `ffmpeg -i`, `measure_loudness_for_generation` |
| `analyse-a` | la passe A seule (avec enveloppe) |
| `enveloppe` | `measure_edge_envelope` seul |

Paires : `analyse-avant` → `analyse` (bloquante : temps froid et chaud, mémoire, annulation) ; `enveloppe` → `analyse-a` (informative : le surcoût de la validation et de l'écrêtage pour les menus, qui ne valident pas aujourd'hui). Chaque appel part d'un contexte d'analyse neuf : aucun cache ne sert le second passage « à chaud ». Un test non ignoré (`sound_oracle::routes::analysis`) vérifie que les deux routes de la paire rendent les mêmes faits.

Annulation de `analyse` : le contexte signale « décodage commencé » à la première sortie de ffmpeg (`cancellation::emit`) ; le délai de `cancel` court à partir de cet événement, comme pour les générateurs. Trois dates, comme ci-dessous.

## Format de l'oracle

`capture/<route>.jsonl` : un enregistrement canonique par ligne (clés triées), clé `(input, route, settings, role)` :

- `outcome` (`ok` ou `refused`) et `refusal` : `{code, params}`, jamais le texte traduit ;
- `notices` : avis d'harmonisation (code, rôle, gain, limitation, niveaux), nombres tels que le code les rend ;
- `members` : chemin dans le pack ou le dossier, SHA-256 et taille des membres audio ;
- `measures` : rapport de la pastille, rapport du vérificateur, comptes de la correction.

Un nombre non fini est écrit en chaîne (`"inf"`, `"-inf"`, `"nan"`). Jamais de chemin absolu, de nom de temporaire, d'adresse mémoire d'outil, d'horodatage ni de durée : l'étape `replay` le prouve.

Rôles : `menu`, `title`, `story` (menus ; `menu` et `story` au Simplifié, qui n'a pas de titre d'histoire), `stage` (graphe), `pair` (deux sons refusés dans un même projet), `project` (projet réel), `included` (agrégat), `libre`, `libre-historique`, `avance` (envoi d'un projet : réglages stockés en texte à virgule, indicateur `addSilence` historique, graphe d'auteur), `analyse`, `corriger`, `corriger-tout` (avec toutes les suggestions de silence facultatives), `level`.

Un son entre dans l'envoi du catalogue et dans l'agrégat tel quel, dans un pack minimal (jamais traité par un générateur) ; un pack donné par `--pack` entre tel quel. Les six réglages passent sur tous les témoins et sur au plus 8 sons du corpus, choisis pour couvrir extensions, fréquences et formats (champ `wide` de `inputs.json`).

## Comparer

```powershell
node bench/sound-oracle/compare.mjs <oracle>/capture <autre>/capture --lot <nom>
```

Les écarts attendus d'un changement sont versionnés dans `bench/sound-oracle/ecarts-attendus/<nom>.json` (`--lot <nom>`) ; copiés dans `<oracle>/ecarts-attendus/` pour la comparaison, qui les lit à cet endroit :

```json
{ "ecarts": [{ "input": "t:short-*", "route": "menus", "field": "refusal" }] }
```

`input` accepte un `*` final ; `field` est un chemin pointé (préfixe) ou `*` ; `settings` et `role` sont facultatifs, comme `raison` (texte libre) et `condition` (ce qui justifie la règle). Une règle `"facultatif": true` est permise sans être exigée. Un écart listé est « attendu », tout autre est un défaut. Code de sortie 1 s'il y a un défaut ou une règle non facultative dont l'écart n'apparaît pas. Le résumé est rendu par route et par famille.

## Temps, mémoire, annulation

### Capture de référence pour un autre ffmpeg

`e47_reference.json` est indexé par SHA-256 du **binaire** ffmpeg. L'entrée
Windows existante reste intégralement identique ; son outil a l'empreinte
`1a65d5b0b10d8d9a81d2824a3538046a40ed3607c906b335a166add87613f705`
(celle documentée par `menus_law`, confirmée avec `src-tauri/tools/ffmpeg.exe`).
Un outil inconnu fait échouer le test, avec son SHA et cette procédure.

Depuis la racine, préparer **une seule fois** la copie de l'origine :

```powershell
node bench/sound-oracle/capture-e47.mjs
$env:STORY_STUDIO_FFMPEG_PATH = (Resolve-Path src-tauri/tools/ffmpeg.exe).Path
$env:E47_REFERENCE_OUT = Join-Path $PWD 'src-tauri/target/e47-captured.json'
$env:CARGO_TARGET_DIR = Join-Path $PWD 'src-tauri/target'
$env:TAURI_CONFIG = '{"bundle":{"resources":[]}}'
New-Item -ItemType Directory -Force src-tauri/target/e47-tmp | Out-Null
$env:TEMP = Join-Path $PWD 'src-tauri/target/e47-tmp'
$env:TMP = $env:TEMP
cargo test --offline --manifest-path src-tauri/target/e47-origin/src-tauri/Cargo.toml --lib write_e47_reference_dump -- --ignored --nocapture
```

Fedora/macOS (adapter uniquement le chemin absolu du ffmpeg à capturer) :

```sh
node bench/sound-oracle/capture-e47.mjs
mkdir -p src-tauri/target/e47-tmp
TAURI_CONFIG='{"bundle":{"resources":[]}}' STORY_STUDIO_FFMPEG_PATH=/chemin/absolu/ffmpeg E47_REFERENCE_OUT="$PWD/src-tauri/target/e47-captured.json" CARGO_TARGET_DIR="$PWD/src-tauri/target" TMPDIR="$PWD/src-tauri/target/e47-tmp" cargo test --offline --manifest-path src-tauri/target/e47-origin/src-tauri/Cargo.toml --lib write_e47_reference_dump -- --ignored --nocapture
```

Le préparateur utilise `git archive 05b43bc8`, puis copie seulement le module de
test, la fixture nécessaire à sa compilation et sa déclaration. Il refuse un
dossier existant. Le test ignoré écrit 60 combinaisons menus/Simplifié, jamais
depuis le moteur testé. Fusionner l'entrée SHA obtenue dans la fixture versionnée,
en conservant toutes les autres entrées et les 30 références graphe Windows.
Les graphes restent une porte externe ignorée : leurs UUID sauvegardés sont requis.
Rejouer ensuite `cargo test --lib e47_reference` sur la tête avec le même outil.
L'override `TAURI_CONFIG` dispense seulement cette compilation de test des
ressources de paquet absentes de l'archive (Piper notamment) ; il ne modifie
aucun fichier de configuration. Sous PowerShell, retirer ensuite
`Remove-Item Env:TAURI_CONFIG` avant de compiler l'application.

- Chaque mesure se fait dans un processus neuf, avec des dossiers temporaires neufs (`TEMP`, `TMP`, `TMPDIR` redirigés) ; seul l'appel de production est chronométré (le son de remplissage, l'image, le pack dérivé et les empreintes en sont exclus) ; le fichier d'entrée est lu avant chaque mesure pour amorcer le cache de l'OS de la même façon des deux côtés. « Chaud » est le second passage dans le même processus.
- Paires ABBA, au moins 10, prolongées jusqu'à 30 si l'intervalle à 95 % du logarithme du rapport chevauche le seuil de +3 % (+20 ms en absolu pour le titre court). Verdicts : passé, régression, indécis (arrêt, à examiner).
- L'essai ancien/ancien arrête la série et le dit si son intervalle dépasse le seuil : la machine n'est pas au repos. La charge CPU est lue au début et à la fin de chaque étape de temps.
- Mémoire : un seul PowerShell (Windows) ou `ps` (ailleurs) relève l'arbre du binaire de test et de ses enfants à période fixe ; la période réelle est notée. Un ffmpeg plus bref que la période peut échapper au relevé. Paires alternées A/B (contre lui-même sans `--binary-b`), verdict sur l'écart des pics : passé sous 64 Mo, régression au-dessus, indécis sinon.
- Annulation des générateurs : attente maximale de 30 s du premier enfant ffmpeg observé dans l'arbre du test, puis signal par fichier au binaire (lecture toutes les 5 ms, au plus 200 stat/s pendant cette attente). Fin sans enfant ou délai dépassé = échec explicite. t0 est daté par le harnais à l'envoi du signal : les quelques ms de transmission comptent. t1 (`releasedMs`) est le maximum du retour + effacement des temporaires et du premier relevé sans ffmpeg. Seuil strict de 500 ms, sans ajout de la période de relevé. La période demandée reste 50 ms (environ 52 ms sur macOS) : aucun coût supplémentaire de ps/CIM. La disparition reste une borne haute à une période près ; les enfants déjà observés restent suivis après la fin de leur parent. Les anciens binaires A gardent leur délai historique, informatif ; B doit être recompilé pour le protocole fichier. La route analyse garde son protocole de progression.

## Campagne Windows d'attribution des temps d'analyse

Préparer hors de l'heure de mesure (PowerShell, depuis la racine du worktree) :

```powershell
node bench/sound-oracle/run.mjs --oracle "$PWD/bench/sound-oracle/out-attribution" --campaign preparation --only build
$ref = '<oracle-de-référence>/windows-x86_64'
$seance = @('--binary-a', "$PWD/bench/sound-oracle/out-attribution/bin/story_studio_lib-release.exe", '--binary-reference', "$ref/bin/story_studio_lib-release.exe", '--oracle', "$PWD/bench/sound-oracle/out-attribution", '--reference', $ref, '--ffmpeg', "$PWD/src-tauri/tools/ffmpeg.exe", '--corpus', '<corpus>', '--sample', '<dossier-de-travail>/liste.json', '--pack', 'leo=<dossier-de-travail>/packs/leo.zip', '--rayon', '4', '--timeout-scale', '3')
node bench/sound-oracle/seance-attribution.mjs @seance --only build
node bench/sound-oracle/seance-attribution.mjs @seance --only setup
```

Le build prépare la tête **release**. A est le binaire release existant de la référence ; son
`env.json` porte le commit du harnais reproductible, dont les chemins produit audio
(`src-tauri/src/support/audio_norm`, `src-tauri/src/native_pack`, `src-tauri/src/commands/audio_level.rs`)
sont identiques à ceux du commit de référence.
Ne pas reconstruire A depuis la tête. Le SHA de ffmpeg est vérifié contre la référence ;
les SHA des deux binaires et les réglages sont figés à la première préparation.
Pour changer de binaires ou de corpus : nouveau `--campaign`.

Commande de mesure, machine au repos, après ces préparations :

```powershell
node bench/sound-oracle/seance-attribution.mjs @seance
```

Ordre : bruit R/R pastille et menus, bruit mono tête/tête, `bench:mono-4min`,
enveloppe/A sans mono, diagnostic écrêtage, pastille R/H− puis H−/H+, menus
R/H− puis H−/H+, relevé menus. Les consommateurs ne partent que si tous les
bruits sont qualifiés. R/H− emploie la référence en A et la tête en B, route
simple ; H−/H+ emploie la tête des deux côtés. Les clés d'état et paires brutes
sont distinctes pour chaque contraste. `mono_enabled` s'applique avant les deux
passages. Seuils inchangés : consommateur 1,03 et mono 1,02 ; 10 à 30 paires
alternées, IC95 appariés. Menus : prolongation et porte sur le froid seulement,
chaud toujours rapporté. « Froid » = processus/contexte neufs, entrée préchargée.

Budget par invocation : 60 min, dernier processus interrompu à l'échéance ; une
étape a aussi son délai (`--step-minutes 12`, multiplié par `--timeout-scale`,
plafonné par le budget restant). Le résumé conserve les résultats indécis.
`run/attribution/resume.txt` : une ligne par contraste, verdict, médiane des ratios,
IC95 du ratio géométrique, différence médiane en ms et IC95 de la différence
moyenne. `state.json` garde toutes les paires froides et chaudes. Une relance
conserve les étapes faites **et échouées**. Rejouer explicitement :

```powershell
node bench/sound-oracle/seance-attribution.mjs @seance --redo bench:menus-r-hmoins
```

Le relevé séparé `inventory/releve.json` utilise un proxy ffmpeg Windows compilé
par `rustc` (sans dépendances), avec SHA par `certutil`. Ses temps sont à ignorer.
Par contenu : canaux observés, passes source/sortie, phases A/B/encodage, lancements,
octets d'instantanés copiés estimés (comptabilité par chemin canonique selon le
contrat du moteur), empreintes des membres. Les traces brutes locales comportent
des chemins. Le proxy et les SHA ne sont jamais employés dans les séries de temps.
Le relevé a son propre délai maximal de 5 min et se reprend par
`--redo inventory:menus`. Les octets des empreintes de membres sont hors du temps
production ; ce relevé ne prétend pas isoler causalement le temps des instantanés.

**Interprétation :** sur un projet mixte, H−/H+ désactive aussi les sommes stéréo
et peut modifier un plan Fold. Il mesure l'ensemble du détecteur ; seul le WAV
mono de la pastille isole la somme mono. Consulter les canaux et les empreintes des membres
avant de conclure pour les menus. Aucune substitution si `p:mon-projet` manque.
Le diagnostic écrêtage compare les mêmes args de passe A stricte avec enveloppe,
avec/sans la branche clip, et exige le même SHA de tous les couples temps/RMS.
La copie des args dans le harnais doit suivre toute évolution de `pass_a::args`.

Fumée réelle, binaire debug précompilé, WAV court (aucun verdict consommateur) :

```powershell
node bench/sound-oracle/seance-attribution.mjs --smoke --binary-a src-tauri/target/debug/deps/<binaire-de-test>.exe --oracle "$PWD/src-tauri/target/attribution-smoke/oracle"
```

Avis ajoutés : `addedNoticeCode` contraint une règle `field: notices` aux
avis ajoutés en fin de liste portant ce code. Un avis déjà présent, ses valeurs,
sa suppression et tout autre code restent comparés. `ecarts-attendus/E4-4.json` utilise cette contrainte
pour `c:* / agregat / included` et `t:* / agregat`.
L'identité persistante est vérifiée avant toute sélection, même `--only` / `--redo`.
Chaque paire achevée est sauvegardée avec ses IC ; une expiration marque le
contraste incomplet dans `resume.txt`, également après `--redo`.
Le relevé menus ne mesure pas les hachages exécutés par le moteur. Le filtre
`pan=mono|c0=0.5*c0-0.5*c1` permet de relever un plan Fold appliqué par contenu.
Sans ce filtre, le verdict interne reste non exposé : aucune conclusion négative
n'est déduite de son absence. Ce relevé partiel ne remplace pas le verdict interne.
Les SHA des membres proviennent de la relecture ZIP hors chronomètre ; les champs
`hashedSourceBytes` / `hashedOutputBytes` sont retirés. H−/H+ menus est le
« coût global du détecteur (mono et stéréo) ».
