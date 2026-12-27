// Textes de l'accueil du site : mêmes sections et mêmes clés dans les trois langues.
const discord = 'https://discord.gg/XrpRm5PTG7';

export const content = {
  fr: {
    locale: 'fr_FR',
    title: 'Ajouter ses propres histoires sur la Lunii — Story Studio',
    description:
      'Logiciel gratuit pour ajouter tes histoires, podcasts et musiques sur ta Lunii V2 ou V3, ou enregistrer ta voix. Windows, Mac et Linux.',
    card: 'social-card.png',
    cardTitle: 'Story Studio — À toi de choisir ce que raconte sa Lunii',
    cardAlt: 'Story Studio : à toi de choisir ce que raconte sa Lunii',
    nav: { main: 'Liens principaux', project: 'Liens du projet', docs: 'Documentation' },
    hero: {
      title: 'À toi de choisir ce que raconte sa Lunii',
      lead: 'Son podcast du soir, ses musiques préférées, une chaîne YouTube, un conte lu par mamie ou un quiz inventé ensemble.',
      text: 'Story Studio prépare le son et les images, puis transfère tes histoires sur la Lunii.',
      free: 'Logiciel gratuit et open source.',
      devices: 'Lunii V2 et V3',
      beta: 'Bêta',
      news: 'Nouveautés',
      alt: 'Catalogue de packs avec deux Lunii connectées',
    },
    download: {
      all: 'Voir les téléchargements',
      windows: 'Télécharger pour Windows',
      macos: 'Télécharger pour macOS Apple Silicon',
      linux: 'Télécharger pour Linux',
      windowsMeta: 'Windows 10 ou plus récent · EXE x64',
      macosMeta: 'macOS 13.3 ou plus récent · DMG ARM64',
      linuxMeta: 'Linux x86_64 · AppImage',
      mobile: 'À installer sur un ordinateur : Windows, Linux ou macOS',
      fallback: 'Ce bouton ouvre la page GitHub Releases.',
      version: 'Version',
      megabytes: 'Mo',
      kilobytes: 'Ko',
    },
    packs: {
      title: "Deux packs d'histoires gratuits pour commencer",
      items: ["La colère, le premier jour d'école, apprendre à dire non…", 'Le train, la piscine, la peur du noir…'],
      note: 'Télécharge le ZIP, puis ouvre-le dans Story Studio avec <strong>Modifier un pack existant</strong>.',
    },
    features: [
      {
        image: 'youtube',
        title: '« Et si on le mettait sur ta Lunii ? »',
        paragraphs: [
          "Cherche un podcast par son nom ou colle l'adresse d'une chaîne YouTube, puis choisis tes épisodes : chacun devient une histoire. Une longue vidéo à chapitres peut même être découpée en plusieurs histoires.",
          "Tu as déjà les fichiers ? Dépose ses musiques préférées, active <strong>Auto-next</strong> et les morceaux s'enchaînent tout seuls : la Lunii devient son lecteur de musique.",
        ],
        alt: 'Une vidéo YouTube découpée en six histoires, une par chapitre',
      },
      {
        image: 'pictograms',
        title: 'Et pour les images ?',
        paragraphs: [
          "Story Studio t'en propose une d'après chaque titre, parmi près de 1 600 pictogrammes. Tu gardes, tu changes, ou tu mets la tienne.",
        ],
        alt: "Pictogrammes proposés d'après le titre de chaque épisode",
      },
      {
        image: 'audio',
        title: 'Ou raconte\u2011la toi\u2011même',
        paragraphs: [
          'Enregistre-toi au micro, enlève les hésitations, pose une musique sur une deuxième piste et règle les fondus.',
        ],
        alt: 'Atelier audio avec plusieurs prises de voix, un bruitage et une musique',
      },
      {
        image: 'graph',
        title: 'Invente une histoire dont ton enfant choisit la suite',
        paragraphs: [
          "Dans l'éditeur graphe, tu relies les scènes entre elles : chaque choix ouvre un chemin, et deux chemins peuvent se rejoindre.",
        ],
        alt: "Une histoire à embranchements dans l'éditeur graphe",
      },
      {
        image: 'simulator',
        title: "Essaie ton pack avant de l'envoyer",
        paragraphs: [
          'Ouvre le simulateur, tourne la molette, appuie sur OK : tu vois et tu entends ce que ton enfant aura sur sa Lunii. Il est disponible dans tous les éditeurs et depuis le catalogue.',
        ],
        alt: "Le pack Léo la licorne dans l'éditeur par menus, avec le simulateur ouvert",
      },
      {
        image: 'lunii',
        title: 'Deux enfants, deux Lunii, une seule bibliothèque',
        paragraphs: [
          'Retrouve tous tes packs par leur couverture, avec tes favoris et tes étiquettes. Branche une Lunii, ou deux, et envoie tes histoires sur celle que tu veux.',
          'Une histoire corrigée se met à jour sans changer de place. Tu peux aussi ranger, masquer ou supprimer les histoires déjà présentes.',
        ],
        alt: "Les histoires rangées sur la Lunii d'Armand, avec un onglet pour celle de Zoé",
      },
    ],
    extras: {
      title: 'Et aussi',
      items: [
        { doc: 'concept', title: 'Trois éditeurs', text: 'Simplifié pour une seule histoire, par menus pour les dossiers et sous-dossiers, en graphe pour les embranchements.' },
        { doc: 'modifier-un-pack-existant', title: 'Reprendre un pack', text: 'Modifie un pack existant, ou regroupes-en plusieurs en un seul.' },
        { doc: 'verifier-un-pack', title: 'Réparer un pack', text: 'Vérifie et corrige un pack qui fonctionne mal.' },
        { doc: 'creer-un-pack-depuis-un-podcast', title: 'Suivre une émission', text: "Repère les nouveaux épisodes d'un podcast ou d'une chaîne." },
        { doc: 'voix-locales-piper-xtts', title: 'Voix de synthèse', text: 'Fais lire un texte par une voix générée sur ton ordinateur.' },
        { doc: 'preparer-les-images', title: 'Créer des images', text: "Recadre les tiennes, ou crées-en à partir d'un titre." },
      ],
      note: 'Tes projets et tes fichiers restent sur ton ordinateur, sans télémétrie.',
    },
    questions: {
      title: 'Questions fréquentes',
      items: [
        {
          question: 'Comment ajouter ses propres histoires sur une Lunii ?',
          answer: 'Crée ton pack dans Story Studio, branche ta Lunii en USB et choisis <a href="/story-studio/docs/verifier-et-generer-un-pack/">Envoyer sur la Lunii</a>.',
        },
        {
          question: 'Comment mettre des MP3, un podcast ou de la musique ?',
          answer: 'Dépose tes fichiers, ou <a href="/story-studio/docs/creer-un-pack-depuis-un-podcast/">cherche le podcast par son nom</a> : chaque morceau ou épisode devient une histoire. Avec Auto-next, elles s\'enchaînent toutes seules.',
        },
        {
          question: 'Comment enregistrer sa voix pour la Lunii ?',
          answer: '<a href="/story-studio/docs/enregistrer-un-audio/">Enregistre-toi au micro</a> de ton ordinateur, retouche le son dans l\'atelier audio, puis transfère ton histoire.',
        },
        {
          question: 'Où trouver des histoires gratuites pour Lunii ?',
          answer: `Commence par <a href="#packs">les deux packs à télécharger</a>. Beaucoup de podcasts pour enfants sont aussi gratuits, et tu peux échanger avec d'autres parents <a href="${discord}">sur Discord</a>.`,
        },
        {
          question: 'Avec quelles Lunii ça marche ?',
          answer: "Avec les Lunii V2 et V3, depuis un ordinateur Windows, Linux ou Mac Apple Silicon. La Flam n'est pas prise en charge.",
        },
        {
          question: "Est-ce un logiciel officiel de Lunii ?",
          answer: "Non. Story Studio est un logiciel gratuit fait par un parent, sans lien avec Lunii. Les packs officiels s'achètent toujours sur la boutique de Lunii.",
        },
      ],
    },
    origin: {
      title: 'Pourquoi Story Studio ?',
      paragraphs: [
        "Je cherchais un outil simple pour créer des histoires audio pour mon enfant. En tant qu'ancien monteur vidéo, je ne retrouvais pas ce qui me semblait essentiel : une interface visuelle, directe et fluide, sans ligne de commande ni dossiers compliqués.",
        "Alors je l'ai fait, <strong>avec l'aide d'outils d'intelligence artificielle</strong>. Les choix de conception, la direction du projet et la validation finale restent humains.",
      ],
    },
    install: {
      title: 'Installer Story Studio',
      systems: [
        { system: 'Windows', version: '10 ou plus récent', text: "Lance l'installeur EXE." },
        { system: 'Mac Apple Silicon', version: 'macOS 13.3 ou plus récent', text: "Ouvre le DMG et glisse Story Studio dans Applications. Au premier lancement, fais un Contrôle-clic sur l'app puis choisis « Ouvrir »." },
        { system: 'Linux', version: 'x86_64', text: "Installe le DEB ou le RPM, ou utilise l'AppImage." },
      ],
      all: 'Tous les téléchargements',
      details: 'Précisions par système',
      readme: 'README.fr.md#installer-story-studio',
      backup: 'Sauvegarde ta Lunii avant le premier envoi, et garde une copie de tes packs.',
      beta: 'Story Studio est encore en bêta : il peut rester des bugs.',
      alt: 'Accueil de Story Studio : éditeurs, catalogue, podcast, YouTube et projets récents',
    },
    community: {
      title: 'Une idée, un bug, un coup de main ?',
      text: "Viens discuter, demander de l'aide ou essayer les versions bêta.",
      join: 'Rejoindre le Discord',
    },
    footer: {
      disclaimer: "Story Studio est un outil communautaire. Il n'est ni affilié à Lunii, ni soutenu ou sponsorisé par Lunii.",
      source: 'Code source',
      bug: 'Signaler un bug',
      license: 'Licence MIT',
    },
  },

  en: {
    locale: 'en_US',
    title: 'Add your own stories to Lunii — Story Studio',
    description:
      'Free software to add your own stories, podcasts and music to Lunii My Fabulous Storyteller (V2 and V3), or record your voice. Windows, Mac and Linux.',
    card: 'social-card-en.png',
    cardTitle: 'Story Studio — You choose the stories their Lunii tells',
    cardAlt: 'Story Studio: you choose the stories their Lunii tells',
    nav: { main: 'Main links', project: 'Project links', docs: 'Documentation (in French)' },
    hero: {
      title: 'You choose the stories their Lunii tells',
      lead: 'Their bedtime podcast, their favorite songs, a YouTube channel, a fairy tale read by Grandma, or a quiz you made up together.',
      text: 'Story Studio prepares the sound and pictures, then transfers your stories to My Fabulous Storyteller by Lunii.',
      free: 'Free and open source software.',
      devices: 'Lunii V2 and V3',
      beta: 'Beta',
      news: "What's new",
      alt: 'Audiobook catalogue with two Lunii devices connected',
    },
    download: {
      all: 'See all downloads',
      windows: 'Download for Windows',
      macos: 'Download for macOS Apple Silicon',
      linux: 'Download for Linux',
      windowsMeta: 'Windows 10 or later · EXE x64',
      macosMeta: 'macOS 13.3 or later · DMG ARM64',
      linuxMeta: 'Linux x86_64 · AppImage',
      mobile: 'To install on a computer: Windows, Linux or macOS',
      fallback: 'This button opens the GitHub Releases page.',
      version: 'Version',
      megabytes: 'MB',
      kilobytes: 'KB',
    },
    packs: {
      title: 'Two free audiobooks to get you started',
      items: ['Anger, the first day of school, learning to say no… (in French)', 'The train, the swimming pool, being afraid of the dark… (in French)'],
      note: 'Download the ZIP, then open it in Story Studio with <strong>Edit an existing audiobook</strong>.',
    },
    features: [
      {
        image: 'youtube',
        title: '“What if we put it on your Lunii?”',
        paragraphs: [
          'Search for a podcast by name or paste the address of a YouTube channel, then pick your episodes: each one becomes a story. A long video with chapters can even be split into several stories.',
          'Already have the files? Drop in their favorite songs, turn on <strong>Auto-advance</strong>, and the tracks play one after another: the Lunii becomes their music player.',
        ],
        alt: 'A YouTube video split into six stories, one per chapter',
      },
      {
        image: 'pictograms',
        title: 'And what about pictures?',
        paragraphs: [
          'Story Studio suggests one based on each title, from a library of nearly 1,600 pictograms. Keep it, change it, or use your own.',
        ],
        alt: 'Pictograms suggested from the title of each episode',
      },
      {
        image: 'audio',
        title: 'Or tell the story yourself',
        paragraphs: [
          'Record yourself with a microphone, cut out the hesitations, add music on a second track and adjust the fades.',
        ],
        alt: 'Audio workshop with several voice takes, a sound effect and music',
      },
      {
        image: 'graph',
        title: 'Make up a story where your child decides what happens next',
        paragraphs: ['In the Graph editor, you connect the scenes: each choice opens a path, and two paths can meet again.'],
        alt: 'A branching story in the Graph editor',
      },
      {
        image: 'simulator',
        title: 'Try your audiobook before you send it',
        paragraphs: [
          'Open the simulator, turn the wheel, press OK: you see and hear what your child will get on their Lunii. It is available in every editor and from the catalogue.',
        ],
        alt: 'The Léo la licorne audiobook in the Menu editor, with the simulator open',
      },
      {
        image: 'lunii',
        title: 'Two children, two Lunii devices, one library',
        paragraphs: [
          'Find all your audiobooks by their covers, with your favorites and tags. Plug in one Lunii, or two, and send your stories to whichever you like.',
          'When you fix a story, it updates without losing its place. You can also reorder, hide or delete the stories already on the device.',
        ],
        alt: "The stories on Armand's Lunii, with a tab for Zoé's",
      },
    ],
    extras: {
      title: 'And also',
      items: [
        { doc: 'concept', title: 'Three editors', text: 'Simple for a single story, Menu for folders and subfolders, Graph for branching paths.' },
        { doc: 'modifier-un-pack-existant', title: 'Edit an audiobook', text: 'Change an existing audiobook, or combine several into one.' },
        { doc: 'verifier-un-pack', title: 'Repair an audiobook', text: 'Check and fix an audiobook that does not work properly.' },
        { doc: 'creer-un-pack-depuis-un-podcast', title: 'Follow a show', text: 'Spot the new episodes of a podcast or a channel.' },
        { doc: 'voix-locales-piper-xtts', title: 'Synthetic voices', text: 'Have a text read by a voice generated on your computer.' },
        { doc: 'preparer-les-images', title: 'Create pictures', text: 'Crop your own, or create them from a title.' },
      ],
      note: 'These links open the guides, in French. Your projects and files stay on your computer, with no telemetry.',
    },
    questions: {
      title: 'Frequently asked questions',
      items: [
        {
          question: 'How do I add my own stories to Lunii?',
          answer: 'Create your audiobook in Story Studio, plug in your Lunii with a USB cable and choose <strong>Send to Lunii</strong>.',
        },
        {
          question: 'Can I put MP3 files, podcasts or music on it?',
          answer: 'Yes. Drop in your files, or search for the podcast by name: each track or episode becomes a story. With Auto-advance, they play one after another.',
        },
        {
          question: 'Can I record my own voice?',
          answer: "Yes. Record yourself with your computer's microphone, touch up the sound in the audio workshop, then transfer your story.",
        },
        {
          question: 'Can I get stories in English?',
          answer: 'Yes, by adding them yourself: English podcasts for children, your own audio files, or your own voice. The two audiobooks to download here are in French.',
        },
        {
          question: 'Which Lunii devices does it work with?',
          answer: 'Lunii V2 and V3, from a Windows, Linux or Apple Silicon Mac computer. The Flam is not supported.',
        },
        {
          question: 'Is this official Lunii software?',
          answer: "No. Story Studio is free software made by a parent and is not connected with Lunii. Official audiobooks are still sold in Lunii's own store.",
        },
      ],
    },
    origin: {
      title: 'Why Story Studio?',
      paragraphs: [
        'I was looking for a simple tool to create audio stories for my child. As a former video editor, I could not find what felt essential to me: a visual, direct and fluid interface, with no command line and no complicated folders.',
        'So I made it, <strong>with the help of artificial intelligence tools</strong>. People still make the design decisions, guide the project and give the final approval.',
      ],
    },
    install: {
      title: 'Install Story Studio',
      systems: [
        { system: 'Windows', version: '10 or later', text: 'Run the EXE installer.' },
        { system: 'Apple Silicon Mac', version: 'macOS 13.3 or later', text: 'Open the DMG and drag Story Studio into Applications. The first time, Control-click the app and choose “Open”.' },
        { system: 'Linux', version: 'x86_64', text: 'Install the DEB or RPM package, or use the AppImage.' },
      ],
      all: 'All downloads',
      details: 'Details for each system',
      readme: 'README.md#install-story-studio',
      backup: 'Back up your Lunii before you send anything for the first time, and keep a copy of your audiobooks.',
      beta: 'Story Studio is still in beta: some bugs may remain.',
      alt: 'Story Studio home screen: editors, catalogue, podcast, YouTube and recent projects',
    },
    community: {
      title: 'An idea, a bug, a helping hand?',
      text: 'Come and chat, ask for help or try beta versions.',
      join: 'Join the Discord',
    },
    footer: {
      disclaimer: 'Story Studio is a community tool. It is not affiliated with, endorsed by, or sponsored by Lunii.',
      source: 'Source code',
      bug: 'Report a bug',
      license: 'MIT License',
    },
  },

  it: {
    locale: 'it_IT',
    title: 'Aggiungi le tue storie alla Lunii — Story Studio',
    description:
      'Software gratuito per aggiungere storie, podcast e musica alla Fabbrica delle Storie di Lunii (V2 e V3), o registrare la tua voce. Windows, Mac e Linux.',
    card: 'social-card-it.png',
    cardTitle: 'Story Studio — Scegli tu che cosa racconta la sua Lunii',
    cardAlt: 'Story Studio: scegli tu che cosa racconta la sua Lunii',
    nav: { main: 'Link principali', project: 'Link del progetto', docs: 'Documentazione (in francese)' },
    hero: {
      title: 'Scegli tu che cosa racconta la sua Lunii',
      lead: 'Il podcast della buonanotte, le sue canzoni preferite, un canale YouTube, una fiaba letta dalla nonna o un quiz inventato insieme.',
      text: 'Story Studio prepara audio e immagini, poi trasferisce le tue storie sulla Fabbrica delle Storie di Lunii.',
      free: 'Software gratuito e open source.',
      devices: 'Lunii V2 e V3',
      beta: 'Beta',
      news: 'Novità',
      alt: 'Catalogo di audiolibri con due Lunii collegate',
    },
    download: {
      all: 'Vedi i download',
      windows: 'Scarica per Windows',
      macos: 'Scarica per macOS Apple Silicon',
      linux: 'Scarica per Linux',
      windowsMeta: 'Windows 10 o successivo · EXE x64',
      macosMeta: 'macOS 13.3 o successivo · DMG ARM64',
      linuxMeta: 'Linux x86_64 · AppImage',
      mobile: 'Da installare su un computer: Windows, Linux o macOS',
      fallback: 'Questo pulsante apre la pagina GitHub Releases.',
      version: 'Versione',
      megabytes: 'MB',
      kilobytes: 'KB',
    },
    packs: {
      title: 'Due audiolibri gratuiti per cominciare',
      items: ['La rabbia, il primo giorno di scuola, imparare a dire di no… (in francese)', 'Il treno, la piscina, la paura del buio… (in francese)'],
      note: 'Scarica lo ZIP, poi aprilo in Story Studio con <strong>Modifica un audiolibro esistente</strong>.',
    },
    features: [
      {
        image: 'youtube',
        title: '«E se lo mettessimo sulla tua Lunii?»',
        paragraphs: [
          "Cerca un podcast per nome o incolla l'indirizzo di un canale YouTube, poi scegli gli episodi: ognuno diventa una storia. Un lungo video con capitoli può anche essere diviso in più storie.",
          'Hai già i file? Aggiungi le sue canzoni preferite, attiva <strong>Avanzamento automatico</strong> e i brani si susseguono da soli: la Lunii diventa il suo lettore musicale.',
        ],
        alt: 'Un video YouTube diviso in sei storie, una per capitolo',
      },
      {
        image: 'pictograms',
        title: 'E per le immagini?',
        paragraphs: [
          'Story Studio ne propone una in base a ogni titolo, tra quasi 1.600 pittogrammi. Puoi tenerla, cambiarla o usare la tua.',
        ],
        alt: 'Pittogrammi proposti in base al titolo di ogni episodio',
      },
      {
        image: 'audio',
        title: 'Oppure raccontala tu',
        paragraphs: [
          'Registrati al microfono, elimina le esitazioni, aggiungi della musica su una seconda traccia e regola le dissolvenze.',
        ],
        alt: 'Laboratorio audio con più registrazioni della voce, un effetto sonoro e una musica',
      },
      {
        image: 'graph',
        title: 'Inventa una storia in cui è tuo figlio a scegliere il seguito',
        paragraphs: ["Nell'Editor a grafo colleghi le scene tra loro: ogni scelta apre un percorso, e due percorsi possono ricongiungersi."],
        alt: "Una storia a bivi nell'Editor a grafo",
      },
      {
        image: 'simulator',
        title: 'Prova il tuo audiolibro prima di inviarlo',
        paragraphs: [
          'Apri il simulatore, gira la rotella, premi OK: vedi e senti quello che tuo figlio troverà sulla sua Lunii. È disponibile in tutti gli editor e dal catalogo.',
        ],
        alt: "L'audiolibro Léo la licorne nell'Editor a menu, con il simulatore aperto",
      },
      {
        image: 'lunii',
        title: 'Due bambini, due Lunii, un solo catalogo',
        paragraphs: [
          'Ritrova tutti i tuoi audiolibri dalla copertina, con i preferiti e le etichette. Collega una Lunii, o due, e invia le storie a quella che vuoi.',
          'Una storia corretta si aggiorna senza cambiare posto. Puoi anche riordinare, nascondere o eliminare le storie già presenti.',
        ],
        alt: 'Le storie sulla Lunii di Armand, con una scheda per quella di Zoé',
      },
    ],
    extras: {
      title: 'E anche',
      items: [
        { doc: 'concept', title: 'Tre editor', text: 'Semplificato per una sola storia, a menu per cartelle e sottocartelle, a grafo per i percorsi a bivi.' },
        { doc: 'modifier-un-pack-existant', title: 'Modificare un audiolibro', text: 'Modifica un audiolibro esistente, o uniscine diversi in uno solo.' },
        { doc: 'verifier-un-pack', title: 'Riparare un audiolibro', text: 'Verifica e correggi un audiolibro che non funziona bene.' },
        { doc: 'creer-un-pack-depuis-un-podcast', title: 'Seguire un programma', text: 'Scopri i nuovi episodi di un podcast o di un canale.' },
        { doc: 'voix-locales-piper-xtts', title: 'Voci sintetiche', text: 'Fai leggere un testo da una voce generata sul tuo computer.' },
        { doc: 'preparer-les-images', title: 'Creare immagini', text: 'Ritaglia le tue, o creale a partire da un titolo.' },
      ],
      note: 'Questi link aprono le guide, in francese. I tuoi progetti e i tuoi file restano sul tuo computer, senza telemetria.',
    },
    questions: {
      title: 'Domande frequenti',
      items: [
        {
          question: 'Come aggiungere le proprie storie alla Lunii?',
          answer: 'Crea il tuo audiolibro in Story Studio, collega la Lunii con un cavo USB e scegli <strong>Invia alla Lunii</strong>.',
        },
        {
          question: 'Posso metterci MP3, podcast o musica?',
          answer: "Sì. Aggiungi i tuoi file, o cerca il podcast per nome: ogni brano o episodio diventa una storia. Con l'Avanzamento automatico si susseguono da soli.",
        },
        {
          question: 'Posso registrare la mia voce?',
          answer: "Sì. Registrati con il microfono del computer, ritocca l'audio nel laboratorio audio, poi trasferisci la tua storia.",
        },
        {
          question: 'Posso avere storie in italiano?',
          answer: 'Sì, aggiungendole tu: podcast italiani per bambini, i tuoi file audio o la tua voce. I due audiolibri da scaricare qui sono in francese.',
        },
        {
          question: 'Con quali Lunii funziona?',
          answer: 'Con le Lunii V2 e V3, da un computer Windows, Linux o Mac Apple Silicon. La Flam non è supportata.',
        },
        {
          question: 'È un software ufficiale di Lunii?',
          answer: 'No. Story Studio è un software gratuito creato da un genitore, senza legami con Lunii. Gli audiolibri ufficiali si acquistano sempre nel negozio di Lunii.',
        },
      ],
    },
    origin: {
      title: 'Perché Story Studio?',
      paragraphs: [
        "Cercavo uno strumento semplice per creare storie audio per mio figlio. Da ex montatore video, non trovavo ciò che ritenevo essenziale: un'interfaccia visiva, diretta e fluida, senza riga di comando né cartelle complicate.",
        "Così l'ho creato, <strong>con l'aiuto di strumenti di intelligenza artificiale</strong>. Le scelte progettuali, la direzione del progetto e la convalida finale restano umane.",
      ],
    },
    install: {
      title: 'Installare Story Studio',
      systems: [
        { system: 'Windows', version: '10 o successivo', text: 'Avvia il programma di installazione EXE.' },
        { system: 'Mac Apple Silicon', version: 'macOS 13.3 o successivo', text: "Apri il DMG e trascina Story Studio in Applicazioni. Al primo avvio, fai Control-clic sull'app e scegli «Apri»." },
        { system: 'Linux', version: 'x86_64', text: "Installa il DEB o l'RPM, oppure usa l'AppImage." },
      ],
      all: 'Tutti i download',
      details: 'Dettagli per ogni sistema',
      readme: 'README.it.md#installare-story-studio',
      backup: 'Fai un backup della tua Lunii prima del primo invio e conserva una copia dei tuoi audiolibri.',
      beta: 'Story Studio è ancora in beta: può restare qualche bug.',
      alt: 'Schermata iniziale di Story Studio: editor, catalogo, podcast, YouTube e progetti recenti',
    },
    community: {
      title: "Un'idea, un bug, una mano?",
      text: 'Vieni a parlare, chiedere aiuto o provare le versioni beta.',
      join: 'Entra nel Discord',
    },
    footer: {
      disclaimer: 'Story Studio è uno strumento della community. Non è affiliato, approvato o sponsorizzato da Lunii.',
      source: 'Codice sorgente',
      bug: 'Segnala un bug',
      license: 'Licenza MIT',
    },
  },
};
