# Banc N sous Windows

Le moteur joue sur la sortie par défaut. Le banc date les gestes dans la base QPC et capte le son en WASAPI loopback dans cette même base. Il reprend le capteur et l’étalonnage du banc W, fournis par un patch de qualification (`--patch`). Les seuils de la porte sont ceux de l’analyse (`analyze.mjs`).

**Mesure principale des latences : l’horloge du pilote.** La capture loopback ajoute environ 128 ms (mise en tampon WASAPI), ce qui rend les gestes « indéterminés ». Les verdicts de latence (gestes, arrêts, curseur, écoute) se lisent donc sur l’horodatage de présentation fourni par `cpal` (`OutputCallbackInfo::timestamp()`, `callback` et `playback`) : geste → instant de présentation prévu de la première trame non silencieuse ; arrêt → instant de présentation de la dernière trame non nulle, rampe de 4 ms comprise ; curseur → position annoncée contre la trame que le pilote présente à cet instant. Base de temps : celle du geste (QPC sous Windows) ; sous macOS (CoreAudio) et Linux (ALSA / PipeWire), `cpal` ne donne que des écarts, le banc les ajoute à « maintenant » (horloge monotone du processus). Ces verdicts portent l’étiquette « horloge du pilote, à valider par la boucle acoustique » tant que la validation ci-dessous n’est pas faite. La capture loopback reste utilisée pour les critères sans latence (raccords, continuité, trous, froid) et figure en `loopbackInformatif` pour les latences. Pour la capture, le biais médian est soustrait du temps brut : tenu si le brut respecte le seuil, manqué si le corrigé le dépasse, indéterminé entre les deux. Le verdict exige un étalonnage valide et tous les repères demandés.

ffmpeg est résolu par le résolveur de l’application (variable `STORY_STUDIO_FFMPEG_PATH`, puis dossier `tools` du dépôt), y compris dans le binaire de test `--release` du banc : plus de copie des outils dans `target\release\deps`.

## Commandes

```powershell
# Fumée sonore avec cache de compilation chaud, environ 3 à 5 min
node bench/audio-output-n/run.mjs --smoke
# Campagne release N, environ 45 min plus la compilation
node bench/audio-output-n/run.mjs
# Exécuter une étape encore absente ou rejouer explicitement une étape
node bench/audio-output-n/run.mjs --only stops
node bench/audio-output-n/run.mjs --redo calib
node bench/audio-output-n/run.mjs --redo stops
node bench/audio-output-n/run.mjs --smoke --redo joins
```

La racine par défaut est `%USERPROFILE%\ss-qualif-n`. Les options `--root <dossier>`, `--patch <qualif.patch>` et `--ffmpeg <ffmpeg.exe>` l’adaptent à l’installation. Les preuves et `state.json` sont indépendants dans `run/release`, `run/debug`, `run/smoke-debug` et `run/smoke-release`. Les fixtures sont partagées. Une relance conserve les étapes réussies ou échouées. Un prérequis échoué bloque ses dépendants jusqu’à son rejeu explicite. Le délai d’une étape interrompt aussi ses processus enfants.

Un critère `manqué` ou `indéterminé` donne le code de sortie `2` tant que le résultat est conservé. Le résumé nomme les critères concernés et leur étape, enregistrée avec l'état `unqualified`. `--redo <étape>` remplace son résultat.

Pour une capture comparable, garder la même sortie Windows à 100 %, couper les notifications et les autres sources sonores. Le banc joue des tons. Une fumée valide l’instrumentation, la porte s’évalue sur la campagne release.

| Étape | Mesure |
|---|---|
| `setup`, `build`, `calib` | Prépare les fixtures et le binaire, puis vérifie 40 clics en release ou 10 en fumée. |
| `gestures`, `stops` | 25 mesures par geste en release. Les arrêts exigent une capture complète de la fenêtre de mesure et un ton continu jusqu'au geste. |
| `joins` | Deux prises continues et une prise à morceaux de 50 ms par chemin. Publie le plancher et les raccords du chemin ordinaire et du convertisseur Rust. Si le mélangeur est déjà à 44,1 kHz, le convertisseur reste non mesuré. |
| `continuity` | 600 s et un mot audio par seconde. Vérifie le contenu au rappel à 44,1 kHz et les incidents du pilote et de capture. Le verdict p95 du curseur exige tous les marqueurs WASAPI et au moins 20 observations exploitables. |
| `cold1`, `cold4` | Recette déjà constituée, cache de travail neuf. Date le geste avant la préparation et l’ouverture, relève l’état natif et mesure le premier son en capture. |
| `listen` | MP3 court par le fournisseur direct borné. Mesure le délai sans copie PCM de travail. |
| `load` | CPU et mémoire du processus Rust pendant quatre sources superposées. |

Les résultats indiquent **non mesuré** pour l’état visible à 100 ms, les octets lus et le RSS cumulé en écoute fichier, le ZIP, W dans la même campagne, les latences à chaud pendant les pics et le rendu, la référence de mémoire à +128 Mio, le quota de 3 Gio et les octets à l’ouverture, les ffmpeg à une seconde et le son périmé sur la carte. Le test Rust couvre 1 000 gestes à réponses retardées côté rappel.

## Dix veilles réelles

Préparer la release avec `run.mjs --only setup` puis `run.mjs --only build`. Lancer ensuite `node bench/audio-output-n/sleep.mjs` avec la même racine et le casque habituel.

1. Au signal, mettre le PC en veille pendant 10 s, le réveiller puis le déverrouiller.
2. Attendre le signal après 20 s d’observation. Appuyer alors sur Entrée dans les 60 s pour un seul Play explicite.
3. L'outil vérifie le réveil, l'état `interrupted` et le son à partir de la capture qui était armée avant la veille. Un trou entre le réveil et Play invalide le cycle.
4. Les prises par cycle et `resultats.json` sont dans `run/release/sleep`. Une relance reprend les cycles absents. `node bench/audio-output-n/sleep.mjs --redo 4` reprend uniquement le quatrième cycle.

Compter environ 15 min pour dix cycles sans attente prolongée. Le verdict de porte exige 10/10.

## Validation acoustique : la boucle micro (une fois, environ 10 min)

But : vérifier que l’horloge du pilote dit vrai, en comparant l’instant annoncé à celui du son réellement capturé. Lecture et capture se font en natif (`cpal`) sur un même périphérique USB : un micro de mesure USB avec sortie casque intégrée.

1. Brancher le micro et un casque sur sa prise. **Avant de lancer, baisser au minimum le volume casque du micro et le volume Windows de ce périphérique, et mettre l’écoute de contrôle du micro (monitoring / sidetone) au minimum ou coupée** : le larsen vient de cette écoute de contrôle, dont le gain ne dépend pas du signal du banc. Poser ensuite le casque contre le micro (une oreillette sur la grille), dans une pièce calme. Ne pas porter le casque. Couper les autres sons.
2. Lister les périphériques : `node bench/audio-output-n/ara.mjs`. Repérer le nom du micro (il figure dans les deux listes, sortie et entrée).
3. Lancer : `node bench/audio-output-n/ara.mjs --device "<nom>"` (une partie du nom lue à l’étape 2, sans tenir compte de la casse ; elle doit désigner un seul périphérique de sortie et un seul d’entrée).
4. Ne toucher à rien pendant environ 8 min : 25 Play, 25 sauts, 25 arrêts, après une montée de volume prudente.
5. Lire la dernière ligne : `concorde à ± X ms` (l’horloge du pilote est fiable à X ms près : l’étiquette « à valider » peut être retirée) ou `ne concorde pas` (garder l’écart médian et le dossier `run\ara`). `REFUSÉ` : capture trop bruitée, saturée, trop faible ou larsen, avec la raison ; corriger la pose du casque et relancer.

Sécurités : en plus des réglages de l’étape 1 (volume du micro et écoute de contrôle au minimum, le banc ne touche jamais au volume du système), le niveau du signal part à −40 dBFS et monte de 6 dB à la fois jusqu’à un niveau capturé suffisant ; si un son persiste après la fin d’un signal (larsen par l’écoute de contrôle du micro), le banc s’arrête sur-le-champ. En cas de sifflement ou de son qui monte, couper le casque et interrompre la commande (Ctrl+C). Le seuil de concordance est un écart p95 de 10 ms par geste. La commande affiche aussi les **latences acoustiques réelles** (son capturé − geste) de Play, du saut et de l’arrêt sur le micro : ce sont les critères de porte sans horloge du pilote (l’arrêt est daté sur le dernier échantillon au-dessus du seuil relatif, rampe de 4 ms corrigée). Résultats : `run\ara\ara-resultat.json`.
