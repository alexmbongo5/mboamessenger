# mboa Messenger

Monorepo pour mboa Messenger : application Expo (Android, iOS et Web) et API Cloudflare Workers/Hono avec D1.

## Prérequis

- Node.js 22.13 ou 24.3 (ou une version plus récente prise en charge par React Native 0.86.3)
- npm 10 ou version ultérieure

## Installer les dépendances

Depuis la racine du dépôt :

```powershell
npm install
```

## Application mobile et Web

Copie `mobile/.env.example` vers `mobile/.env` et ajuste `EXPO_PUBLIC_API_URL` si nécessaire. Pour le Worker local, utilise `http://localhost:8787` sur le Web, `http://10.0.2.2:8787` sur un émulateur Android, ou l'adresse IP locale de ton ordinateur sur un appareil physique.

```powershell
npm run check:mobile
npm run typecheck:mobile
npm run dev:mobile
```

Dans Expo, appuie sur `a` pour Android, `i` pour iOS (macOS requis pour le simulateur iOS) ou `w` pour le Web.

### Icône et écran de démarrage

Le logo carré `mobile/assets/mboa-logo.png`, dérivé de `mobile/logo icone.jpeg`, est utilisé comme icône iOS/Android, icône adaptative Android, favicon Web et image de l'écran de démarrage natif. Le splash reste affiché pendant le chargement des polices ; sur le Web, le même logo est montré pendant cette attente. Les changements d'icône et de splash sont natifs : ils nécessitent de reconstruire le binaire avec EAS (`eas build --profile production --platform android` ou `--platform ios`) et ne sont pas appliqués par une mise à jour OTA seule.

### Clavier des discussions

`ChatScreenLayout` et `useChatKeyboard` centralisent la géométrie du clavier, les safe areas et le viewport Web. La discussion conserve le `FlatList` inversé visuellement et ses mécanismes d'envoi, de synchronisation et de médias.

- iOS utilise le `KeyboardAvoidingView` du contrôleur clavier avec son décalage automatique mesuré ; l'en-tête reste hors de la zone redimensionnée.
- Android conserve `softwareKeyboardLayoutMode: "resize"` et l'edge-to-edge obligatoire sur Android 16. Expo SDK 57 n'expose plus de commutateur `edgeToEdgeEnabled`. Le `KeyboardAvoidingView` n'ajoute pas de padding Android : le redimensionnement de la fenêtre est l'unique mécanisme de déplacement.
- Le Web suit `visualViewport` pour adapter la hauteur visible au clavier mobile. La police du champ reste à 16 px pour éviter le zoom automatique sur Safari.

Pour vérifier le clavier, lancer `npm run dev:mobile`, ouvrir une discussion, puis essayer une saisie courte et un texte de cinq lignes. Répéter avec emojis, pièces jointes, rotation portrait/paysage, texte système agrandi, ouverture/fermeture rapide et défilement des messages. Vérifier sur appareil réel Android que le champ reste au-dessus du clavier avec Gboard et le clavier Samsung, et sur Safari iOS/Chrome Android que le viewport visible suit le clavier. Lancer aussi le scénario avec une conversation longue et une presque vide ; le dernier message doit rester visible sans double déplacement.

Les jetons, le mode d’apparence et les préférences de l’appareil sont enregistrés dans SecureStore sur iOS/Android et dans le stockage local sur le Web. La taille du texte et l'envoi des confirmations de lecture sont appliqués dans la messagerie. Les préférences de notifications et de présence restent locales ; elles ne pilotent pas encore un service de notifications ou la visibilité de présence côté serveur.

### Mode hors ligne

Les discussions et messages affichés proviennent d’abord de la base locale : SQLite (`expo-sqlite`, migrations `user_version`) sur Android/iOS et IndexedDB versionnée sur le Web. La synchronisation authentifiée `GET /api/sync?since=<curseur>` applique les ajouts et tombstones, et les WebSockets reprennent les événements après ce curseur. Les messages sont enregistrés dans une outbox locale ordonnée avant l’envoi ; le Worker déduplique chaque tentative avec l’UUID client déjà protégé par une contrainte unique. Les tentatives différées utilisent un délai exponentiel. Une déconnexion efface les conversations, messages, contacts, file d’envoi et médias locaux.

Scénarios de vérification manuelle :

1. **Mode avion au lancement** : après une synchronisation en ligne, ferme puis relance l’application en mode avion. Les conversations et l’historique déjà consultés doivent s’afficher depuis le stockage local, sans écran de chargement réseau.
2. **Envoi hors ligne puis retour du réseau** : en mode avion, envoie un texte. La bulle apparaît immédiatement avec l’horloge. Rétablis le réseau : l’outbox l’envoie une seule fois et la bulle passe aux coches.
3. **Coupure pendant un envoi** : coupe le réseau pendant la requête d’envoi, puis reconnecte-toi. La tentative est reprise avec le même UUID ; le destinataire ne reçoit pas de doublon. Après épuisement des tentatives, les actions « Réessayer » et « Supprimer » restent disponibles.
4. **Grosse liste de discussions** : précharge plusieurs centaines de discussions, relance hors ligne et cherche un nom ou un texte de message. La recherche porte sur le cache local et la liste reste virtualisée.

La synchronisation incrémentale est aussi accessible avec `GET /sync?since=<curseur>`. Pour valider les schémas locaux et les routes après modification, exécute les commandes de vérification décrites ci-dessous. La création de groupes et les stories texte nécessitent une connexion ; les stories photo/vidéo sont placées dans une outbox locale et reprises au retour du réseau.

### Messages vocaux

La tranche vocale utilise `expo-audio` **57.0.5** (version épinglée dans `mobile/package.json`). Un appui long sur le micro enregistre un fichier m4a sur iOS/Android ou webm sur le Web ; glisse à gauche pour annuler et vers le haut pour verrouiller, puis utilise les commandes accessibles Pause, Supprimer et Envoyer. L’enregistrement est limité à cinq minutes, conserve une forme d’onde de 40 valeurs et est placé dans l’outbox avant tout transfert. Le Web conserve les blobs audio dans IndexedDB ; le mobile conserve les fichiers dans le répertoire document. La reprise transfère le vocal puis envoie le message avec son UUID client. Les messages reçus se lisent dans le lecteur intégré (1×, 1,5×, 2×) et leur écoute est signalée au serveur. Les médias vocaux sont relayés vers R2 par le Worker ; la reprise d’un upload interrompu renvoie le fichier complet.

Scénarios vocaux à vérifier manuellement dans Expo Go et sur le Web : refuser l’accès au microphone et suivre l’aide affichée ; annuler un enregistrement par glissement ou bouton accessible et vérifier qu’aucun message n’est ajouté ; verrouiller, mettre en pause puis envoyer ; envoyer en mode avion puis reconnecter et vérifier la bulle horloge devenue message envoyé ; couper le réseau pendant l’upload puis vérifier la reprise ; lire un vocal venant d’une autre plateforme, changer la vitesse et vérifier l’indicateur d’écoute.

### Photos et albums

La galerie multi-sélection, la caméra, l’aperçu avec retrait, ordre numéroté, recadrage carré, rotation, légende et option HD utilisent `expo-image` **57.0.5**, `expo-image-picker` **57.0.20** et `expo-image-manipulator` **57.0.21**. Les images sont converties en JPEG avant l’envoi ; la qualité standard limite le côté long à 1 600 px et l’option HD à 2 560 px. Chaque fichier est limité à 16 Mo. Les albums de 2 à 10 photos sont transférés dans l’ordre vers les URLs signées du Worker puis envoyés en un message idempotent. La progression et l’annulation sont visibles dans la bulle ; une annulation laisse le message en échec avec l’action « Réessayer ». Les photos sélectionnées hors ligne restent dans l’outbox locale (fichiers persistants sur mobile, blobs IndexedDB sur le Web). Les photos reçues sont mises en cache pour rester consultables hors connexion. Sur le Web, le sélecteur accepte plusieurs images, et le glisser-déposer ou le collage d’images ouvre également l’aperçu d’album.

Scénarios photo à vérifier : sélectionner et envoyer un album de 10 photos avec légende ; retirer et réordonner une photo avant l’envoi ; tourner et recadrer une photo, avec et sans qualité HD ; coller ou déposer une image dans le chat Web ; couper le réseau pendant le transfert et vérifier l’annulation, l’état d’échec puis la reprise ; rouvrir hors connexion une discussion contenant une photo déjà mise en cache.

### Vidéos

La sélection ou la capture vidéo utilise `expo-image-picker` **57.0.20**, la lecture partagée `expo-video` **57.0.5** et les miniatures natives `expo-video-thumbnails` **57.0.2**. Sur le Web, la miniature JPEG est générée à partir de la première image vidéo dans le navigateur. Les vidéos MP4, MOV et WebM sont limitées à 3 minutes et 64 Mo ; la miniature JPEG (2 Mo maximum) est transférée avec la vidéo vers les URLs signées du Worker et stockée dans R2. Chaque message conserve un UUID client dans l’outbox, sa légende et ses métadonnées ; les transferts reprennent après reconnexion avec progression et annulation. Une vidéo envoyée s’affiche avec sa miniature, sa durée et son poids. Le lecteur unique est utilisé dans les stories, les posts et la visionneuse des discussions ; il applique `preload="metadata"` sur le Web et conserve une miniature visible avant la première image. Sur Android/iOS, `expo-video` reçoit une source seulement lorsque la vidéo est active ou explicitement préchargée, et demande un tampon avant de 2 secondes ; ce réglage est une préférence native, pas une garantie d’équivalence ni de quantité exacte de données transférées par rapport à `preload` HTML. Le changement de surface met en pause la lecture précédente et retire la source inactive (sauf l’élément de métadonnées de la story suivante). Les miniatures reçues se chargent en arrière-plan et sont mises en cache localement. Le flux vidéo accepte les requêtes HTTP par plages d’octets, nécessaires au chargement et à la recherche dans la vidéo.

Scénarios vidéo à vérifier : choisir une vidéo de moins de trois minutes et l’envoyer avec une légende ; refuser une vidéo de plus de trois minutes ou de plus de 64 Mo ; vérifier l’aperçu avant envoi et la lecture d’une vidéo reçue ; passer hors ligne après la sélection puis reconnecter pour vérifier la reprise de l’outbox ; couper le réseau pendant l’envoi et vérifier progression, annulation et réessai ; ouvrir une vidéo depuis un autre appareil et vérifier la miniature signée.

### Documents

Le sélecteur natif/Web utilise `expo-document-picker` **57.0.3** et l’ouverture/partage du fichier local utilise `expo-sharing` **57.0.22**. Les fichiers acceptés sont PDF, Word (DOC/DOCX), Excel (XLS/XLSX), PowerPoint (PPT/PPTX), TXT, LOG, CSV et ZIP ; les extensions exécutables dangereuses sont refusées avant sélection de l’aperçu et revalidées par le Worker. La limite est de 50 Mo. Le document est copié dans l’outbox locale (fichier persistant sur mobile, blob IndexedDB sur Web), puis transféré par URL signée avec progression, annulation et reprise hors ligne. La bulle affiche le type, le nom et le poids ; toucher la carte télécharge le fichier à la demande, le met en cache avec son extension originale, puis ouvre la feuille de partage du système pour l’ouvrir dans une application compatible.

Scénarios document à vérifier : envoyer un PDF et un fichier Office/ZIP puis ouvrir le document reçu depuis une autre plateforme ; vérifier l’envoi hors ligne puis le retour du réseau ; interrompre le transfert et utiliser « Réessayer » ; sélectionner un document de 50 Mo puis un fichier trop lourd ; tenter de sélectionner un `.exe`/`.js` et vérifier le refus explicite ; ouvrir hors ligne un document déjà téléchargé.

Pour valider les exports Web et Android, depuis `mobile/` :

```powershell
npx expo export --platform web
npx expo export --platform android
```

### APK de production sous Windows

EAS Build local (`eas build --local`) n'est pas pris en charge sous Windows. Depuis `mobile/`, lance :

```powershell
npm run build:production:android
```

Cette commande démarre un build EAS distant avec le profil `production-apk`; les fichiers exclus par `mobile/.easignore` ne sont pas envoyés. Le projet courant n'étant pas un dépôt Git, le script configure explicitement `EAS_NO_VCS` et `EAS_PROJECT_ROOT`. Le build utilise la clé de signature déjà gérée dans le compte EAS. Il faut être connecté à ce compte. Les paramètres du profil sont définis dans `mobile/eas.json`.

### Partage d’un compte Mboa

Le lien public est `https://mboamessenger.com/u/<username>`; son seul identifiant est le nom d’utilisateur. Le Worker intercepte `/u/*` et `/.well-known/assetlinks.json` sur le domaine existant, avant la réécriture générale Cloudflare Pages, afin que ces chemins ne chargent jamais l’application Web. Il expose uniquement le nom d’utilisateur, le nom affiché et la photo déjà publique. La page utilise un cache court; les demandes sont aussi limitées par adresse IP dans chaque instance Worker. Ajoute en plus une règle Cloudflare de limitation de débit pour `mboamessenger.com/u/*` afin d’avoir une limite distribuée entre instances.

Android utilise le package `com.mboa.messenger`. Les empreintes publiques SHA-256 du certificat EAS d’upload et du certificat de signature Play App Signing sont renseignées dans `ANDROID_SHA256_CERT_FINGERPRINT` de `backend/wrangler.toml`. Si un certificat est renouvelé, récupère sa nouvelle empreinte sans partager la clé privée en exécutant depuis `mobile/` :

```powershell
npx eas-cli credentials --platform android
```

Sélectionne le profil `production-apk`, puis la clé Android/keystore et affiche ou télécharge les informations de certificat. Si tu as déjà le keystore localement, vérifie l’empreinte avec :

```powershell
keytool -list -v -keystore "C:\chemin\vers\mboa-upload.jks" -alias "ALIAS_DU_CERTIFICAT"
```

Les valeurs `SHA256` (jamais les mots de passe ni les fichiers keystore) doivent correspondre aux certificats autorisés. Le Worker les publie dans `https://mboamessenger.com/.well-known/assetlinks.json` sous la forme :

```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.mboa.messenger",
      "sha256_cert_fingerprints": [
        "B8:28:32:0C:B0:27:1C:89:5B:1C:99:ED:B9:18:E4:21:CA:89:BF:51:FB:E3:4F:14:45:09:C9:BE:B0:A5:09:57",
        "79:FB:A6:E0:28:AD:8A:CC:61:EC:51:7F:ED:39:07:54:43:E5:6A:11:DC:BC:BF:D6:A7:E1:42:E0:B0:32:54:93"
      ]
    }
  }
]
```

La configuration Worker contient maintenant les deux empreintes; après déploiement, l’association Android est vérifiée pour les installations signées par la clé EAS d’upload ou par le certificat de signature Play App Signing.

La publication Play Store est disponible. Le lien Android centralisé pointe directement vers la fiche Google Play `https://play.google.com/store/apps/details?id=com.mboa.messenger`. Le téléchargement APK direct reste disponible sur `/download/android` pour les installations hors Play Store et sert l’objet R2 `downloads/mboa-messenger.apk` du bucket `mboa-status-media`. Après le build, charge l’APK depuis `backend/` :

```powershell
npx wrangler r2 object put mboa-status-media/downloads/mboa-messenger.apk --file "C:\chemin\vers\mboa-messenger.apk" --content-type application/vnd.android.package-archive
```

Sans cet objet, la page indique clairement que le téléchargement direct n’est pas encore disponible. Pour une publication Play/App Store, les URL correspondantes sont centralisées dans `ANDROID_DOWNLOAD_URL` et `IOS_APP_STORE_URL`.

Il n’y a pas de compte Apple Developer ni de Team ID configuré. Les Universal Links iOS ne sont donc pas activés et aucun fichier AASA n’est publié; le schéma `mboa://u/<username>` est le repli, déclenché depuis la page de téléchargement lorsque Mboa est installé. Les liens différés après installation ne sont pas disponibles avec la distribution APK directe : il faut rescanner le QR ou rouvrir le lien après installation. Avec une future publication Play Store, Play Install Referrer pourra être évalué séparément.

Ces changements natifs (App Links Android et permission caméra du scanner) nécessitent une nouvelle build :

```powershell
# Depuis mobile/
npm run build:production:android
```

Le déploiement Worker est séparé et modifie la production; après vérification, `npm run deploy:prod` depuis la racine sauvegarde D1, applique les migrations distantes en attente et demande de saisir `OUI`. Cette fonctionnalité n’ajoute aucune migration D1. Vérifie ensuite les App Links, l’ouverture à froid/à chaud, les blocages, les liens d’installation et le scanner sur un appareil Android réel, notamment le Samsung Galaxy A07; les tests automatisés ne remplacent pas ces essais.

## Backend

Depuis la racine du dépôt :

```powershell
npm run typecheck:backend
npm run test:backend
npm run db:migrate:local
npm run dev:backend
```

Une fois Wrangler démarré, vérifier `http://localhost:8787/api/health`.

Pour l'authentification en local, copie `backend/.dev.vars.example` vers `backend/.dev.vars`, puis remplace `JWT_SECRET` par une valeur aléatoire de 32 octets minimum. Tu peux en générer une avec :

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

L'authentification utilise `POST /auth/login` (également disponible sous `/api/auth/login`), `POST /auth/register`, `GET /auth/username-available?username=...` et `GET /api/auth/me` (avec un jeton Bearer). L'inscription demande uniquement un nom d'utilisateur de 3 à 20 lettres, chiffres, points ou `_`, et un mot de passe d'au moins 8 caractères ; la confirmation reste côté application. La disponibilité est vérifiée sans tenir compte de la casse. La connexion accepte les noms d'utilisateur existants et demande le mot de passe ; les identifiants incorrects produisent le message générique `Identifiants incorrects`. Un maximum de cinq tentatives d'inscription ou de connexion est accepté par adresse IP et par nom d'utilisateur sur une fenêtre de 15 minutes. Les mots de passe sont hachés avec PBKDF2-SHA-256 (100 000 itérations, limite de WebCrypto sur Cloudflare Workers) et un sel aléatoire ; les jetons JWT durent sept jours. La migration `0005_usernames_and_login_limits.sql` ajoute un identifiant unique ; les comptes déjà présents reçoivent un identifiant `mboa_` suivi des 12 premiers caractères hexadécimaux de leur identifiant interne, affiché dans leur profil. Après inscription, le Worker renvoie une session afin que l'application connecte immédiatement le nouveau compte.

Le lien « Mot de passe oublié ? » accepte le nom d’utilisateur ou l’e-mail vérifié, envoie un code Resend à usage unique et remplace le mot de passe sans créer de session. Les étapes de migration D1 locale/distante, de configuration des secrets Resend et de vérification du Web de production sont décrites dans [backend/EMAIL_RECOVERY.md](./backend/EMAIL_RECOVERY.md).

Les conversations directes et leurs messages sont fournis par `GET /api/conversations` (pagination par curseur avec `limit` et `cursor`, recherche facultative `q`), `GET /api/sync?since=<curseur>` (changements incrémentaux par compte avec suppressions tombstone), `POST /api/conversations` (création directe par identifiant utilisateur ou groupe par membres), `POST /api/conversations/direct` et `GET /api/conversations/:id/messages`; le flux temps réel utilise `GET /api/conversations/:id/socket`, et la liste reçoit les nouveaux messages et présences via `GET /api/conversations/socket`, avec les sous-protocoles WebSocket `mboa` et `mboa.jwt.<jeton>`. `GET /api/users/search?q=...` (également accessible sous `/users/search`) recherche les noms d’utilisateur et les noms affichés pour la personne connectée. `POST /conversations` est aussi un alias de création sans préfixe API. `PATCH /api/conversations/:id/settings` permet d’épingler, archiver, mettre en sourdine et marquer une discussion comme lue ou non lue ; `DELETE /api/conversations/:id` la retire de la liste de la personne connectée. Les groupes historiques se créent aussi par `POST /api/conversations/groups` avec des numéros de membres. Les administrateurs peuvent gérer les membres via `GET|POST /api/conversations/:id/participants`, `PATCH /api/conversations/:id/participants/:userId/role`, `DELETE /api/conversations/:id/participants/:userId` et mettre à jour les informations avec `PATCH /api/conversations/:id/profile`. La photo du groupe est envoyée par `POST /api/conversations/:id/avatar` ; sa lecture utilise une clé aléatoire non devinable sous `/api/group-avatars/:key`. Un groupe accepte 50 personnes au maximum et conserve toujours au moins un administrateur. CORS accepte les origines définies dans `CORS_ORIGINS`, limitées par défaut à `localhost:8081` en développement.

Le binding Wrangler `CONVERSATIONS` utilise `ConversationHub` pour les hubs de discussion et les inboxes utilisateur (`user:<id>`). Le protocole WebSocket V2 commence par `hello` avec le curseur local ; le serveur envoie ensuite l’heure UTC (`clock`), les événements manqués, puis `ready` avec le curseur serveur. Les événements durables sont séquencés, acquittés et rejoués après reconnexion ; les messages manqués au-delà de la rétention sont récupérés par `/api/sync`. La saisie et la présence ne sont pas rejouées comme historique : l’état de présence des contacts directs est recalculé à la connexion, tandis que seul `lastSeenAt` est conservé dans le stockage du Durable Object utilisateur, jamais dans D1. Les listes de membres de discussion et de contacts directs sont mises en cache dans le stockage DO et invalidées lors des changements de membres, de contacts ou de blocage. Cela évite de relire D1 à chaque événement. Aucune nouvelle classe DO ni migration Wrangler/D1 n’est requise : le schéma interne du DO est initialisé par `ConversationHub`.

Les messages ont un `created_at` UTC défini par le serveur. Le client les affiche dans le fuseau local, avec un formateur partagé pour les bulles, séparateurs de jours, listes de discussions, présence, Stories et Posts. L’heure serveur reçue à l’ouverture du WebSocket compense une horloge système incorrecte ; l’affichage se rafraîchit à minuit, au retour au premier plan et périodiquement pour détecter un changement de fuseau horaire. Les messages en attente gardent leur horodatage local provisoire jusqu’à la synchronisation serveur.

Les statuts sont partagés avec tous les comptes inscrits. Ils peuvent contenir du texte, une photo ou une vidéo, expirent au bout de 24 heures et sont supprimés de R2 par une tâche planifiée horaire. Le texte seul est limité à 700 caractères ; une légende à 300 caractères ; les médias à 20 Mo (JPEG, PNG, WebP, MP4, MOV ou WebM). L'API fournit `GET /api/statuses`, `POST /api/statuses` (JSON `{ "text": "..." }`), `POST /api/statuses/media` (multipart avec `media` et `text` facultatif) et `DELETE /api/statuses/:statusId`. Les liens de lecture des médias sont signés et expirent après dix minutes.

Les Stories sont des publications personnelles photo, vidéo (30 secondes maximum) ou texte, visibles pendant 24 heures. L'API authentifiée fournit `POST /api/stories`, `GET /api/stories/feed`, `GET /api/stories/contacts`, `GET/PATCH /api/stories/privacy`, `POST /api/stories/:storyId/view`, `GET /api/stories/:storyId/views` et `DELETE /api/stories/:storyId`. Le feed renvoie `formatVersion: 1`, un curseur, l'heure serveur et les tombstones ; les vues et suppressions sont idempotentes pour permettre le rejeu hors ligne. Le client conserve le feed local, valide les stories individuellement, fusionne les lignes dans une transaction et ne valide le curseur qu'avec la fusion. Une seule synchronisation story peut s'exécuter à la fois ; après une reconnexion, le client vérifie `/api/health`, attend environ 1,5 s et réessaie les erreurs réseau/serveur avec un délai progressif. Les erreurs transitoires n'effacent pas le feed et ne remplacent pas la liste par un message générique. Les journaux de développement sont préfixés par `[stories-sync]`; chaque réponse Worker expose `X-Request-ID` pour corréler les erreurs avec `wrangler tail`. Ces changements n'exigent aucune migration SQLite ou D1.

### Publication des stories photo/vidéo

L’auteur voit sa photo/vidéo immédiatement dans « Ma story », avec la progression de l’outbox. Le fichier et sa clé d’idempotence sont conservés dans SQLite/IndexedDB ; quitter l’écran ne stoppe pas la synchronisation tant que le processus de l’application reste actif, et un envoi interrompu reprend à la prochaine connexion/ouverture. Si le système suspend ou termine l’application, aucun transfert natif de fond garanti n’est configuré : la reprise se fait au prochain démarrage. « Réessayer » et « Supprimer » sont disponibles après échec.

Le Worker conserve les uploads provisoires dans `story_uploads`. Ils ne sont pas inclus dans les feeds ni dans les notifications ; `POST /api/stories/:storyId/finalize` vérifie les objets R2 puis publie atomiquement une story `ready`, fixe `published_at` et son expiration. Les stories existantes sont migrées `ready`. Le Cron horaire supprime les envois abandonnés et leurs objets R2 après le délai de nettoyage.

Les images non universelles (notamment HEIC) sont converties en JPEG avant l’envoi. Les photos lourdes ou de grandes dimensions sont recompressées dans le pipeline mobile juste avant le transfert ; le Worker ne réencode pas lui-même les images dans R2. La miniature locale de l’auteur reste conservée distinctement lorsque le fichier d’envoi a été recompressé. La compression vidéo n’est pas effectuée.

Pour mettre en service la migration `0037_story_upload_finalization.sql`, depuis la racine :

```powershell
npm run db:migrate:local
npm run deploy:prod
```

`npm run deploy:prod` crée une sauvegarde D1, applique les migrations `--remote` en attente, déploie le Worker puis lance les vérifications de production. Il exige un terminal interactif et la saisie exacte `OUI`. Ne le lancer qu’après validation des tests et par une personne autorisée. Reconstruire Android avec `npm run build:production:android` depuis `mobile/`, iOS avec `eas build --profile production --platform ios`, et exporter le Web avec `npx expo export --platform web`.

Pour exporter l’application Web de production avec ses pages légales, puis la publier sur le domaine principal Cloudflare Pages, depuis la racine :

```powershell
npm run build:web:prod --workspace @mboa/mobile
node .\node_modules\wrangler\bin\wrangler.js pages deploy mobile\dist --project-name mboa-messenger --branch main
```

Le changement de `TERMS_VERSION` exige une nouvelle version Android/iOS pour faire accepter les Conditions mises à jour aux utilisateurs de ces clients.

Vérifications manuelles Android, iOS et Web : publier une photo légère, une photo lourde et une vidéo ; confirmer que l’auteur voit immédiatement le média et la progression, qu’un second compte ne le voit qu’après finalisation, puis vérifier sortie de l’écran, mode avion/reconnexion, échec/réessai et suppression pendant l’envoi. Vérifier également la miniature avant lecture et observer dans l’onglet réseau Web que les vidéos non lues ne dépassent pas le chargement metadata/miniature. Ces essais sur appareils/navigateurs réels restent à effectuer.

### Posts

Le fil Post est authentifié et paginé par curseur (`GET /api/posts`). Les publications, médias, J’aime, commentaires, partages, signalements et notifications sont stockés dans D1 ; les médias utilisent le bucket R2 partagé `STATUS_MEDIA` sous des clés aléatoires. Le Worker filtre les blocages dans les deux sens avant de renvoyer un post, ses compteurs ou ses URLs média. Les URLs média sont publiques et cacheables à long terme après avoir été obtenues depuis l’API filtrée ; une URL copiée reste accessible jusqu’à suppression de l’objet.

Les brouillons, actions et médias sélectionnés hors ligne sont conservés dans SQLite sur mobile et IndexedDB sur le Web. L’outbox synchronise création, J’aime et commentaires avec une clé d’idempotence. À la synchronisation, les images et vidéos de posts qui dépassent 1080×1350 sont redimensionnées en conservant leur ratio, sans agrandissement ; celles qui restent dans ces limites gardent leurs dimensions. Les images conservent aussi la recompression existante au-delà de 500 Ko. Le transcodage vidéo natif utilise `react-native-compressor`; sur le Web, il utilise `MediaRecorder` si le navigateur prend en charge les codecs nécessaires, sinon l’envoi échoue avec un message explicite. Les Stories et les médias des discussions ne sont pas concernés.

`react-native-compressor` ajoute un module natif : reconstruire Android avec `npm run build:production:android` depuis `mobile/`, et iOS avec `eas build --profile production --platform ios`. Les versions installées précédemment ne disposent pas du transcodeur tant qu’elles ne sont pas reconstruites.

### Badges et administration

Applique la migration D1 `0031_verified_admin.sql` avant de lancer les commandes de création du compte officiel :

```powershell
npm run db:migrate:local
npm run db:migrate:remote --workspace @mboa/backend
npm run create:official --workspace @mboa/backend -- --local
npm run create:official --workspace @mboa/backend -- --remote
```

Exécute le seed une seule fois par base, après la migration correspondante. Le mot de passe aléatoire du compte « Mboa Messenger » est affiché une seule fois après la création réussie ; enregistre-le immédiatement dans un gestionnaire de mots de passe. Ne copie pas cette sortie dans un ticket, un journal ou Git. La commande `--remote` vise la base de production configurée dans Wrangler et doit être lancée uniquement par une personne autorisée.

Vérification manuelle de bout en bout, d’abord sur la base locale :

1. Crée le compte officiel, connecte-toi avec ses identifiants, puis vérifie le badge et l’accès au menu Administration.
2. Depuis Administration > Badges, cherche un compte de test, attribue puis retire son badge après confirmation. Vérifie le badge dans son profil, une story, une discussion et un post, sans reconnexion.
3. En tant qu’admin, supprime une story et un post; supprime un groupe en saisissant son nom et un motif, puis vérifie que ses membres reçoivent l’avis officiel.
4. Désactive un compte en confirmant son nom et un motif ; vérifie que la session est immédiatement refusée, puis teste la restauration pendant les 30 jours.
5. Envoie un message officiel à un compte qui n’est pas dans tes contacts et une annonce après avoir vérifié l’aperçu et le nombre de destinataires. Vérifie la notification et la livraison après une période hors ligne ; mets les notifications officielles en sourdine et confirme que le message reste dans la discussion.
6. Publie une story avec le compte officiel et vérifie qu’elle apparaît en premier et est visible depuis un compte non-contact malgré ses réglages de confidentialité. Dans Administration > Toutes les stories, consulte une story non visible autrement et vérifie l’entrée correspondante du journal d’audit.
7. Avec un compte ordinaire, tente chaque action d’administration (`POST`/`DELETE /api/admin/verify/:userId`, `DELETE /api/admin/users/:id`, `DELETE /api/admin/stories/:id`, `DELETE /api/admin/groups/:id`, `POST /api/admin/direct/:userId`, `POST /api/admin/announcements` et `GET /api/admin/stories`) : toutes doivent être refusées.
8. Vérifie que le compte officiel ne peut être ni supprimé ni rétrogradé, que ses variantes de nom sont refusées à l’inscription et au renommage, et que l’administration ne permet pas de lire les messages privés ou de groupe.

Pour tester le contrat et le rejeu local :

```powershell
npm run test --workspace @mboa/mobile
npm run test:backend -- -- stories.test.ts
curl.exe -i "$env:API_URL/api/stories/feed?since=0" -H "Authorization: Bearer $env:JWT"
curl.exe -i -X POST "$env:API_URL/api/stories/$env:STORY_ID/view" -H "Authorization: Bearer $env:JWT"
curl.exe -i "$env:API_URL/api/stories/$env:STORY_ID/views" -H "Authorization: Bearer $env:JWT"
curl.exe -i -X DELETE "$env:API_URL/api/stories/$env:STORY_ID" -H "Authorization: Bearer $env:JWT"
```

Les stories photo/vidéo utilisent une capacité temporaire de cinq minutes (`POST /api/stories` puis `PUT` sur l'URL fournie) ; les médias sont relayés par le Worker vers R2, avec une URL de lecture signée valable jusqu'à l'expiration de la story (24 heures maximum). Les limites applicatives sont 10 Mo par photo, 25 Mo par vidéo, 30 publications par compte et par période de 24 heures ; les règles de confidentialité distinguent les contacts directs, les contacts exclus et une sélection de contacts. Le feed agrège les stories et leurs vues en une requête D1. Les stories expirées et leurs objets R2 sont purgés une fois par heure. La durée vidéo fournie par le client est bornée à 30 secondes, mais le Worker ne décode pas le fichier pour la vérifier.

### Suppression des messages — étape 1

La migration `0018_message_deletion.sql` ajoute les suppressions personnelles (`message_suppressions`) et l’état de suppression globale sans effacer l’identifiant, l’expéditeur ni la date du message. `DELETE /api/messages/:messageId?scope=me|all` supprime pour soi ou pour tous ; `POST /api/messages/bulk-delete` accepte `{ "messageIds": ["..."], "scope": "me" }`. L’ancienne route `DELETE /api/conversations/:conversationId/messages/:messageId` reste disponible et utilise `scope=all` si le paramètre est absent, pour maintenir la compatibilité des clients existants. L’expéditeur peut supprimer pour tous pendant 24 heures ; un admin peut le faire pour un message de groupe. La durée est réglable via `MESSAGE_DELETE_WINDOW_MS` dans `backend/wrangler.toml`. Les suppressions sont limitées à 20 requêtes par compte et par minute.

Une suppression personnelle produit un tombstone uniquement pour le compte concerné ; une suppression globale remplace le contenu en base par un libellé neutre, détache les médias et met leurs clés en file de nettoyage R2. Le nettoyage est lancé en arrière-plan et reste couvert par la tâche planifiée existante. Les événements et les modifications passent par `/api/sync` et le hub temps réel avec des curseurs distincts.

Le client expose les deux portées depuis le menu d’appui long, permet la sélection groupée (100 messages maximum), affiche les messages supprimés pour tous et masque leur contenu dans les citations. Les suppressions « pour moi » restent annulables pendant cinq secondes avant l’envoi ; sans réseau, les suppressions sont gardées dans l’outbox locale puis synchronisées au retour de la connexion. Les caches médias associés sont retirés après confirmation serveur. La base locale SQLite passe à la version 3 et IndexedDB à la version 4 pour conserver la file de suppressions.

Pour tester avec un jeton d’accès et des identifiants de messages réels :

```sh
curl -X DELETE "https://<api>/api/messages/<message-id>?scope=me" -H "Authorization: Bearer <token>"
curl -X DELETE "https://<api>/api/messages/<message-id>?scope=all" -H "Authorization: Bearer <token>"
curl -X POST "https://<api>/api/messages/bulk-delete" -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d "{\"messageIds\":[\"<message-id-1>\",\"<message-id-2>\"],\"scope\":\"me\"}"
```

L’étape n’a pas appliqué la migration distante et n’a pas redéployé le Worker ; le déploiement reste à effectuer après validation de l’intégration.

### Suppression et vidage des discussions — étape 2

La migration `0019_conversation_hiding.sql` ajoute `participants.hidden_at` sans retirer l’utilisateur des groupes ou des discussions directes. `DELETE /api/conversations/:conversationId` masque désormais la discussion uniquement pour l’utilisateur courant ; le prochain message réinitialise ce masquage et la discussion réapparaît dans sa liste. `POST /api/conversations/:conversationId/clear` ajoute des suppressions personnelles pour les messages existants, remet la discussion à l’état lu et laisse les autres participants inchangés. Les événements sont relayés par `/api/sync`, y compris lorsque l’appareil était hors ligne.

Le menu de la discussion et celui de la liste proposent « Vider la discussion » et « Supprimer la discussion ». Le vidage retire aussi les fichiers en attente et les médias du cache local ; une suppression en attente pour tous reste dans l’outbox et sera appliquée à sa reprise. Ces opérations requièrent une connexion : en cas d’échec réseau, le client conserve ou restaure l’état local.

Après application de toutes les migrations sur l’environnement de test :

```sh
curl -X POST "https://<api>/api/conversations/<conversation-id>/clear" -H "Authorization: Bearer <access-token>"
curl -X DELETE "https://<api>/api/conversations/<conversation-id>" -H "Authorization: Bearer <access-token>"
```

Pour tester dans l’app, vider une discussion sur un appareil et vérifier que l’autre conserve ses messages ; synchroniser un second appareil hors ligne puis vérifier les tombstones à sa reconnexion ; supprimer une discussion et vérifier qu’elle disparaît sans que l’utilisateur quitte le groupe ; envoyer ou recevoir un nouveau message puis vérifier qu’elle réapparaît ; répéter les actions pour confirmer leur idempotence et contrôler que le compteur non lu est remis à zéro après le vidage. Cette étape n’a pas appliqué la migration distante ni redéployé le Worker.

### Blocage côté serveur — étape 3

La migration `0020_user_blocks.sql` crée `blocks`, ses index dans les deux directions et la limite de changements de blocage. `POST /api/blocks` avec `{ "userId": "..." }`, `DELETE /api/blocks/:userId` et `GET /api/blocks?limit=100&cursor=...` gèrent la liste, limitée à 100 entrées par page. Les changements sont limités à 20 par compte et par minute et diffusés aux autres appareils du bloqueur par `blocks_updated`.

Les routes REST et le hub temps réel enregistrent un message envoyé dans une discussion directe bloquée comme envoyé, mais le destinataire est masqué par un tombstone personnel : il ne reçoit ni l’événement, ni la notification push, ni le message lors d’une synchronisation ultérieure. Cette suppression reste en place après déblocage. Les groupes communs restent utilisables et leurs messages ne sont pas filtrés par la relation de blocage. Les conversations directes et les invitations directes, la recherche, les stories et les statuts masquent les relations bloquées ; la présence, la saisie et les accusés de lecture ne sont pas relayés entre les deux personnes. Le contenu avatar est omis des réponses de conversations lorsque le propriétaire a bloqué le lecteur.

Vérification manuelle avec deux comptes A et B et des jetons JWT valides :

```sh
curl -i -X POST "https://<api>/api/blocks" -H "Authorization: Bearer <jeton-A>" -H "Content-Type: application/json" -d "{\"userId\":\"<id-B>\"}"
curl -i "https://<api>/api/blocks?limit=100" -H "Authorization: Bearer <jeton-A>"
curl -i -X DELETE "https://<api>/api/blocks/<id-B>" -H "Authorization: Bearer <jeton-A>"
curl -i "https://<api>/api/users/search?q=<nom>" -H "Authorization: Bearer <jeton-A>"
curl -i "https://<api>/api/statuses" -H "Authorization: Bearer <jeton-A>"
curl -i "https://<api>/api/stories/feed" -H "Authorization: Bearer <jeton-A>"
```

Sur deux appareils connectés, bloquer B depuis A et vérifier l’événement de mise à jour sur les autres appareils de A. Envoyer ensuite un message direct de B vers A : B doit rester en état envoyé ; A ne doit recevoir ni bulle, notification, présence, saisie ou accusé de lecture, même après une reconnexion et un déblocage. Vérifier en parallèle qu’un message dans un groupe commun reste visible. Les médias avatar déjà publics et mis en cache avant le blocage ne peuvent pas être révoqués par cette étape ; la protection des URLs de fichiers avatar nécessite une évolution coordonnée avec le chargement d’images client. Aucun endpoint d’appel ou de signalisation d’appel n’existe actuellement dans le Worker : l’empêchement des appels n’est donc pas applicable à cette tranche serveur. Cette étape n’a pas appliqué la migration distante ni redéployé le Worker.

### Blocage côté client — étape 4

Le menu d’actions d’une discussion directe, la fiche du contact et le menu d’actions de la liste proposent « Bloquer ce contact » ou « Débloquer ce contact » avec confirmation. Dans une discussion dont tu as bloqué le contact, le champ de saisie est remplacé par un bandeau avec « Tu as bloqué cet utilisateur » et un bouton « Débloquer » ; les messages texte, médias et réactions sont aussi protégés contre un envoi lancé depuis une feuille déjà ouverte. Les mises à jour `blocks_updated` reçues sur tes autres appareils actualisent le bandeau et le cache local.

Paramètres → Confidentialité → Contacts bloqués affiche les contacts, avatars et actions de déblocage. La liste complète est mise en cache localement pour consultation hors ligne ; les changements nécessitent une connexion et sont synchronisés au retour en ligne. Le cache de l’écran de contacts et la liste locale d’identifiants sont conservés séparément de l’outbox des messages. Aucun signalement n’est soumis par ces commandes ; l’option « Bloquer et signaler » est réservée à l’étape 5.

Pour vérifier dans l’application, ouvre une discussion directe, utilise le menu ⋮ ou la fiche contact pour bloquer, puis vérifie que le bandeau remplace la saisie et qu’un message ne peut pas être mis en file. Débloque depuis le bandeau ; répète depuis le menu de la liste et depuis Paramètres → Confidentialité → Contacts bloqués. Connecte deux appareils au même compte pour vérifier l’actualisation immédiate, puis coupe le réseau et ouvre la liste précédemment chargée pour vérifier son cache hors ligne. Les appels ne sont pas présentés dans l’interface du projet.

### Médias de messages — backend, étape 1

`POST /api/uploads/sign` vérifie l'appartenance à la discussion, la catégorie, le couple MIME/extension, les métadonnées, les limites de taille et le quota avant d'émettre une URL-capacité temporaire. Le client transmet ensuite le corps par `PUT` à l'URL fournie ; il peut annuler un upload encore détaché avec `DELETE /api/uploads/:mediaId`. Le Worker relaie le flux vers le bucket R2 configuré. Il ne s'agit pas d'une URL pré-signée du point d'accès S3 de R2 : cette première tranche utilise le binding R2 du Worker et requiert donc que l'API Worker reste disponible pendant l'upload. Une coupure avant la fin nécessite de réémettre le fichier entier ; l'upload multipart et la reprise par morceaux ne sont pas encore activés.

Les limites applicatives sont de 16 Mio par image, 64 Mio et 180 secondes par vidéo, 10 Mio et 300 secondes par audio, 50 Mio par document, 100 demandes de signature par compte et par 24 heures et 1 Gio d'uploads par compte sur 30 jours. Les formats documentaires acceptés comprennent PDF, DOC/DOCX, XLS/XLSX, PPT/PPTX, TXT, CSV et ZIP ; les extensions exécutables courantes sont refusées. `POST /api/conversations/:id/messages` accepte les types `audio`, `image`, `video`, `document` et `album` avec des identifiants de médias déjà transférés (album image/vidéo de 2 à 10 fichiers). `GET /api/media/:mediaId` émet une URL de lecture à durée limitée réservée aux membres de la discussion, et `POST /api/conversations/:id/messages/:messageId/listened` enregistre l'écoute d'un vocal. Les fichiers temporaires et ceux d'un message supprimé sont nettoyés par la tâche horaire.

Le quota applicatif de 1 Gio par compte sur 30 jours est volontairement inférieur au quota Cloudflare R2 Free (10 Go-mois de stockage Standard) afin de limiter l'usage d'un compte, mais il ne plafonne pas la consommation totale de l'ensemble des comptes du bucket. Les frais et quotas R2 sont agrégés au niveau du compte Cloudflare ; surveille-les séparément. Les limites Workers Free, D1 et R2 et les corps maximaux de requête rappelés ci-dessus restent applicables.

Les limites du plan gratuit Cloudflare ne constituent pas une limite de taille de média spécifique à R2 : la documentation actuelle indique 10 Go-mois de stockage R2 Standard, 1 million d'opérations Class A et 10 millions d'opérations Class B par mois, sans frais de bande passante sortante. R2 facture le stockage au-delà du quota inclus. Pour Workers Free, les limites indiquées sont 100 000 requêtes par jour et 10 ms de CPU par requête ; D1 Free inclut 5 millions de lignes lues et 100 000 lignes écrites par jour, avec 5 Go de stockage total. Le corps de requête maximum Cloudflare Free est 100 Mo, tandis que l'application impose un maximum plus bas de 64 Mo pour ses vidéos. Ces quotas Cloudflare peuvent évoluer : vérifier les [tarifs R2](https://developers.cloudflare.com/r2/pricing/), les [limites Workers](https://developers.cloudflare.com/workers/platform/limits/) et les [tarifs D1](https://developers.cloudflare.com/d1/platform/pricing/) avant un lancement ou une estimation de coûts.

### Visionneuse et fiche Médias

La fiche de chaque discussion propose des onglets Médias, Documents et Liens, alimentés par les messages locaux disponibles (y compris les pièces jointes en attente). Les photos et vidéos s'ouvrent dans une visionneuse plein écran ; le balayage horizontal navigue entre les médias de la discussion, le balayage vers le bas ferme la visionneuse, le pincement et le double-toucher zooment les photos. Les vidéos utilisent les commandes natives Expo Video. Les actions permettent de partager, répondre et supprimer ses propres messages ; « Enregistrer » ouvre la feuille de partage du système, où l'utilisateur peut choisir Photos/Galerie, ce qui reste compatible avec Expo Go. Les médias distants sont mis en cache localement dès leur ouverture, puis restent lisibles hors ligne.

Scénarios manuels à vérifier sur appareils et Web : naviguer entre plusieurs photos et vidéos, zoomer par pincement/double-toucher, fermer par balayage vers le bas, ouvrir un document ou un lien depuis sa fiche, répondre/supprimer depuis la visionneuse, enregistrer une photo/vidéo via la feuille de partage, puis rouvrir un média déjà mis en cache en mode avion.

La base D1 locale est initialisée depuis `backend/migrations`. L'objet Durable Object `ConversationHub` nécessite également l'application de la migration Wrangler `v1`. Pour la première publication du Worker, crée les ressources D1 et R2 et configure Wrangler avant de déployer : `npx wrangler d1 create mboa-db`, reporte l'identifiant fourni dans `backend/wrangler.toml`, puis crée le bucket avec `npx wrangler r2 bucket create mboa-status-media`. Configure les origines Web de production, puis exécute `npm run db:migrate:remote --workspace @mboa/backend` ou, pour une sauvegarde préalable et un déploiement contrôlé, `npm run deploy:prod`. Configure le secret distant avec `npm run secret:jwt --workspace @mboa/backend`.

Les dépendances React Native, Reanimated et Worklets sont également épinglées à la racine pour éviter les versions transitives incompatibles avec Expo CLI dans un monorepo npm.

Les conversations privées et les groupes permettent l'historique paginé, l'envoi texte optimiste via `POST /api/conversations/:id/messages` et la diffusion temps réel par Durable Object/WebSocket. `GET /api/conversations/:id/messages` renvoie les statuts d'envoi ; `POST /api/conversations/:id/messages/read` confirme la lecture et déclenche les reçus ; `POST /api/conversations/:id/messages/:messageId/reactions` ajoute une réaction persistée. Le client reprend le flux WebSocket avec le dernier identifiant reçu après une déconnexion. Les réponses à un message et la suppression de ses propres messages sont disponibles. Les messages vocaux, photos, albums, vidéos et documents sont pris en charge par les routes média décrites ci-dessus ; les appels restent à livrer.

Le profil authentifié est servi par `GET/PATCH /api/me`. `POST /api/me/avatar-upload` émet une capacité d’upload à usage unique, valable cinq minutes ; le client envoie ensuite le fichier par `PUT` à l’URL renvoyée. Le Worker valide le type MIME et limite le fichier à 5 Mo avant de l’écrire dans R2. Ce flux proxifie l’upload par le Worker : ce n’est pas une URL pré-signée S3/R2. Les changements de mot de passe utilisent `POST /api/auth/change-password`, et `DELETE /api/me` exige le mot de passe courant ainsi qu’une confirmation explicite côté application. La migration `0010_user_profiles_and_preferences.sql` ajoute les champs du profil et les capacités d’upload.

Les icônes de groupe utilisent le même upload à capacité temporaire : `POST /api/conversations/:id/avatar-upload` avec `{"contentType":"image/jpeg"}`, `PUT` binaire sur `data.uploadUrl`, puis `PATCH /api/conversations/:id` avec `{"avatarKey":"<data.avatarKey>"}` pour confirmer. Le fichier est limité à 5 Mio et aux types JPEG, PNG ou WebP. La suppression utilise `PATCH` avec `{"avatarKey":null}` ; `PATCH /api/conversations/:id/settings` avec `{"groupInfoPermission":"admins"}` ou `"members"` règle qui peut modifier les informations du groupe ; `GET /api/conversations/:id/avatar-events` renvoie l’historique. La migration D1 additive est `backend/migrations/0016_group_avatar_management.sql`.

Exemple PowerShell après connexion et application des migrations ; remplace les valeurs entre chevrons et le chemin de l’image :

```powershell
$base = 'http://localhost:8787'
$token = '<jeton JWT>'
$conversationId = '<id du groupe>'
$signature = curl.exe -sS -X POST "$base/api/conversations/$conversationId/avatar-upload" `
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' `
  --data-raw '{"contentType":"image/jpeg"}' | ConvertFrom-Json
curl.exe -i -X PUT $signature.data.uploadUrl -H 'Content-Type: image/jpeg' `
  --data-binary '@C:\chemin\vers\avatar.jpg'
$confirmation = @{ avatarKey = $signature.data.avatarKey } | ConvertTo-Json -Compress
curl.exe -i -X PATCH "$base/api/conversations/$conversationId" `
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' `
  --data-raw $confirmation
curl.exe -i -X PATCH "$base/api/conversations/$conversationId" `
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' `
  --data-raw '{"avatarKey":null}'
curl.exe -i -X PATCH "$base/api/conversations/$conversationId/settings" `
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' `
  --data-raw '{"groupInfoPermission":"members"}'
curl.exe -i "$base/api/conversations/$conversationId/avatar-events" `
  -H "Authorization: Bearer $token"
```

Dans l’application, ouvrir la fiche d’un groupe, toucher l’avatar puis l’icône caméra ; choisir ou déposer une image sur le Web, recadrer et valider. Vérifier la progression, l’annulation, l’aperçu actualisé dans la liste et la discussion, puis la suppression confirmée. Pour le cache hors ligne, ouvrir l’image une fois connecté, couper le réseau et vérifier qu’elle reste affichée ; reconnecter un second client pour observer l’événement temps réel.

### Tester la connexion et l'inscription

Applique toutes les migrations, configure `backend/.dev.vars` comme décrit ci-dessus, puis démarre le Worker avec `npm run dev:backend`. L'endpoint accepte le chemin demandé `/auth/login` ainsi que `/api/auth/login` :

```powershell
curl.exe -i -X POST http://localhost:8787/auth/login `
  -H "Content-Type: application/json" `
  --data-raw '{"username":"amina_n","password":"mot-de-passe"}'

curl.exe -i "http://localhost:8787/auth/username-available?username=amina.2"

curl.exe -i -X POST http://localhost:8787/auth/register `
  -H "Content-Type: application/json" `
  --data-raw '{"username":"amina.2","password":"mot-de-passe"}'
```

La vérification du nom renvoie `available: true` ou `false`. Une inscription réussie renvoie directement un jeton JWT et les informations du compte. Pour vérifier la réponse générique de connexion, remplace le mot de passe ; la réponse est `401` avec `Identifiants incorrects`. Au-delà de cinq tentatives sur 15 minutes, l'API répond `429`. L'écran « Créer un compte » vérifie la disponibilité après une pause de 400 ms, puis connecte automatiquement le compte créé :

```powershell
npm run typecheck:backend
npm run test:backend
npm run typecheck:mobile
npm run check:mobile
npm run dev:mobile
```

Dans Expo Go, ouvre l'application sur Android avec `a`, sur iOS avec `i` (simulateur iOS macOS requis) ou sur le Web avec `w`. Configure `EXPO_PUBLIC_API_URL` sur l'adresse accessible du Worker ; utilise `http://10.0.2.2:8787` pour un émulateur Android.
