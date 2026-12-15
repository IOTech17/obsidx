# Internxt Drive Sync

*[English version](README.md)*

Internxt Drive Sync est un plugin communautaire Obsidian qui synchronise, dans les deux sens, un coffre (vault) Obsidian avec [Internxt Drive](https://internxt.com), sur **ordinateur et sur mobile**.

Internxt Drive Sync est un projet indépendant : il n'est **ni affilié à Internxt ni à Obsidian, ni approuvé ou pris en charge par eux**.

Le plugin s'appelait Obsidx jusqu'à la version 0.1.11 ; son identifiant reste `obsidx`, les installations existantes et leurs réglages sont donc conservés.

## Avant d'installer

- **Compte Internxt et offre payante requis.** La connexion passe par l'accès « CLI/rclone » d'Internxt (`/drive/auth/cli/login/access`), que seules certaines offres incluent (par exemple Ultimate). Avec les autres, Internxt répond **402 Payment Required** et le plugin ne peut pas se connecter.
- **API non officielle.** Internxt ne publie pas cette API pour les applications tierces. Le client est porté depuis [rclone-adapter](https://github.com/internxt/rclone-adapter), publié par Internxt, mais Internxt peut changer l'API à tout moment, ce qui pourrait arrêter la synchro jusqu'à une mise à jour du plugin. Le filet de sécurité : quand le serveur répond d'une façon que cette version ne comprend pas (réponse malformée ou inattendue), la synchro **se met en pause d'elle-même** sur cet appareil au prochain point sûr, avant d'écrire quoi que ce soit sur la foi de cette réponse, et attend que vous la repreniez (voir **Suspendre la synchro** plus bas). Rien n'est supprimé sans être archivé d'abord ; gardez tout de même une sauvegarde indépendante de votre vault.
- **Accès au réseau.** Le plugin ne contacte qu'Internxt :
  - `https://gateway.internxt.com` (l'API d'Internxt) : connexion et renouvellement du jeton (`/drive/auth`, `/drive/users`), métadonnées des fichiers et dossiers et flux des changements (`/drive/files`, `/drive/folders`, `/drive/storage/trash`), préparation des envois et téléchargements (`/network/...`) ;
  - les URL de transfert signées (https) que cette API renvoie, pour envoyer et télécharger le contenu chiffré des fichiers. Une URL de transfert qui n'est pas en https est refusée.

  Ces appels servent à se connecter, à savoir ce qui a changé sur le Drive et à transférer vos fichiers. Aucun autre service, aucune statistique d'usage et **aucune télémétrie**, ni côté client ni côté serveur.
- **Fichiers hors du vault.** Aucun. Le plugin ne lit et n'écrit que dans le vault : vos notes, son dossier de travail `.obsidx/` à la racine du vault, ses réglages dans le dossier de configuration du vault et, seulement si vous l'activez, le dossier de configuration à synchroniser. Son état de synchro est dans l'IndexedDB de l'application et la session dans le stockage des secrets d'Obsidian (voir « Sécurité et confidentialité »). Un fichier supprimé sur un autre appareil suit le réglage « Fichiers supprimés » d'Obsidian (corbeille du système, `.trash/` du vault ou suppression définitive ; la dernière version synchronisée reste sur le Drive) ; un fichier qu'Obsidian n'indexe pas va dans la corbeille du système, sinon dans `.trash/`.
- **Code source ouvert.** Licence MIT, voir [LICENSE](LICENSE) et [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Plateformes

| Plateforme | État |
| --- | --- |
| Linux (ordinateur) | Testé sur de vrais appareils, utilisé tous les jours. |
| Android | Testé sur de vrais appareils, utilisé tous les jours. |
| Windows, macOS | Devrait fonctionner (même application de bureau que sous Linux). Pas testé dans Obsidian ; la CI n'y exécute que les tests. |
| iOS, iPadOS | **Jamais testé sur un vrai appareil.** Le code évite ce qu'iOS refuse à notre connaissance, mais lancez d'abord la sonde de plateforme dans un vault de test. |

## Ce que fait le plugin

- **Synchronisation bidirectionnelle** du vault avec un dossier de votre Drive Internxt (par défaut `/Obsidian/<nom du vault>`), sur ordinateur et sur mobile (voir « Plateformes »).
- **Contenu chiffré de bout en bout** par le client Internxt intégré (voir « Sécurité et confidentialité »).
- **Rien n'est jamais détruit** : une version remplacée ou supprimée part dans l'archive distante `.obsidx/archive/` ou dans une corbeille, jamais dans le néant.
- **Notes modifiées sur deux appareils** : fusion à trois voies quand les modifications ne se chevauchent pas, sinon une copie de conflit à côté de la note.
- **Gros fichiers** : jusqu'à la **taille maximale des fichiers** (réglage, 1 Gio par défaut, de 100 à 4096 Mio) quand Obsidian (1.12.3 ou plus récent) et le serveur permettent les transferts par morceaux, sinon 100 Mio − 1 octet sur ordinateur et 20 Mo sur mobile (sur ordinateur, les versions 0.1.7 et antérieures ne reconnaissaient pas la lecture locale par plages d'Obsidian et restaient à 100 Mio − 1 octet quel que soit le réglage). À partir de 100 Mio, un fichier est envoyé en parties de 5 Mio et téléchargé par morceaux de 4 Mio, sans jamais être tenu entier en mémoire. Sur mobile, les limites sont **asymétriques** :
  - **téléchargement** par morceaux de 4 Mio jusqu'à la taille maximale ;
  - **envoi** en un seul bloc jusqu'à 20 Mo (au-delà, Android ferme Obsidian faute de mémoire), puis en parties à partir de 100 Mio ; **entre 20 Mo et 100 Mio, rien n'est envoyé depuis un téléphone** : Internxt refuse l'envoi en plusieurs parties sous 100 Mio ;
  - les notes restent limitées à 20 Mo sur mobile.

  Un fichier distant trop gros pour être téléchargé est ignoré et signalé. Un fichier local trop gros pour être envoyé depuis cet appareil est **gardé sur l'appareil** et signalé (« trop gros pour être envoyé depuis cet appareil, gardé ici » dans le journal) : il n'est jamais envoyé, jamais considéré comme supprimé, et ne bloque rien d'autre. Si vous modifiez sur mobile un gros fichier téléchargé (plus de 20 Mo), votre modification n'est jamais écrasée : elle reste sur le téléphone et est signalée ; pour retrouver la version du Drive, supprimez la copie locale, ou faites la modification depuis un ordinateur.
- **Déclencheurs** : 10 s après le démarrage, au retour sur l'application (si la dernière synchro date de plus de 30 s), au retour du réseau après une coupure, 30 s après la dernière modification (réglable), à la demande (commande, icône du ruban, barre d'état), et des cycles de confirmation programmés par le moteur.
- **Suspendre la synchro** (réglage, commandes « Suspendre la synchro » / « Reprendre la synchro », propre à chaque appareil, conservé au redémarrage) : rien ne se synchronise depuis cet appareil, pas même « Synchroniser maintenant » ou une restauration depuis « Versions précédentes », jusqu'à la reprise. Une synchro déjà en cours s'arrête entre deux opérations. Reprendre lance une synchro. Les autres appareils ne sont pas concernés.
- **Pause automatique sur une réponse inattendue du serveur** : la même suspension, posée par le plugin quand Internxt envoie une réponse malformée ou une erreur HTTP inattendue (par exemple 400, 403 ou 422 ; jamais sur une erreur réseau, un délai dépassé, une erreur serveur, 401, 404 ou 409). L'opération et la raison s'affichent dans une notification persistante, la barre d'état, les réglages et le journal de synchro. Vérifiez s'il existe une mise à jour du plugin, puis reprenez ; si la réponse revient, la synchro se remet en pause. La première synchro après la reprise relit tout le Drive, pour ne rien manquer de ce qui a été écarté entre-temps.

Il faut un compte Internxt dont l'offre ouvre l'accès « CLI/rclone » (par exemple **Ultimate**), voir « Avant d'installer ».

## Installation

Version minimale d'Obsidian : **1.8.7** (le stockage des secrets d'Obsidian est utilisé à partir de 1.11.4, les transferts par morceaux à partir de 1.12.3).

### Depuis le catalogue des plugins communautaires

Une fois le plugin référencé : *Réglages → Modules complémentaires → Parcourir*, cherchez **Internxt Drive Sync**, installez-le et activez-le.

### Via BRAT (versions bêta, aussi sur mobile)

BRAT installe le plugin depuis les *releases* GitHub du dépôt `IOTech17/obsidx` (fichiers `main.js`, `manifest.json` et `styles.css` attachés à chaque version) et le tient à jour.

1. **Installer BRAT** : *Réglages → Modules complémentaires → Parcourir*, cherchez **BRAT** (*Obsidian42 – BRAT*), installez-le et activez-le.
2. **Ajouter le plugin** : commande « BRAT: Add a beta plugin for testing » (ou *Réglages → BRAT → Add beta plugin*), saisissez `IOTech17/obsidx`, gardez la version « Latest version » (choisir une version précise la fige : BRAT ne la mettra plus à jour) et laissez « Enable after installing » coché. Les pré-versions (`1.2.3-beta.1`) sont publiées comme *pre-releases* GitHub ; selon sa version, BRAT les propose dans cette liste ou les suit avec « Latest version ».
3. Vérifiez que « Internxt Drive Sync » est activé dans *Réglages → Modules complémentaires*.
4. **Mises à jour automatiques** : *Réglages → BRAT* → activez « Auto-update plugins at startup » : à chaque démarrage d'Obsidian, BRAT installe la dernière release publiée. Sinon, commande « BRAT: Check for updates to all beta plugins and UPDATE ».

### Par copie manuelle

1. Récupérez `main.js`, `manifest.json` et `styles.css` d'une [version publiée](https://github.com/IOTech17/obsidx/releases) (ou `npm install && npm run build`).
2. Copiez ces trois fichiers dans `<vault>/.obsidian/plugins/obsidx/`. Sur mobile, déposez-les dans ce même dossier du vault (gestionnaire de fichiers, câble USB…).
3. Redémarrez Obsidian et activez « Internxt Drive Sync ».

## Première liaison

1. **Connexion.** *Réglages → Internxt Drive Sync → Se connecter* (ou la commande « Se connecter à Internxt ») : e-mail, mot de passe, code 2FA si le compte en a un. « Rester connecté sur cet appareil » (activé par défaut) garde la session entre deux démarrages, voir « Sécurité ».
2. **Liaison.** *Réglages → Internxt Drive Sync → Lier* (ou la commande « Lier ce vault à Internxt ») :
   - **Nom de l'appareil** : il apparaît dans le nom des copies de conflit créées ici ;
   - **Dossier distant** : `/Obsidian/<nom du vault>` par défaut, modifiable ;
   - **Vérifier** indique ce que la liaison va faire : dossier à créer, dossier vide, vault déjà synchronisé (cet appareil le rejoint), ou dossier qui contient d'autres fichiers (il faut alors cocher une confirmation : les deux contenus seront réunis) ;
   - **Lier** lance aussitôt une première synchronisation.
3. **Autres appareils.** Installez le plugin, connectez-vous, liez le vault **au même dossier distant** : l'appareil rejoint le vault. Une première synchronisation ne supprime jamais rien : elle réunit les deux côtés et crée une copie de conflit pour chaque fichier présent des deux côtés avec un contenu différent.

La barre d'état (l'infobulle de l'icône du ruban sur mobile) affiche l'état : à jour, synchro n/m, k conflits, hors ligne, ⚠ en pause, ⏸ synchro suspendue, ⚠ en pause (réponse inattendue du serveur), ⚠ distant introuvable, ⚠ se reconnecter. Un clic propose l'action utile (se connecter, examiner les suppressions, ouvrir les conflits, synchroniser, reprendre une synchro suspendue).

Sur mobile, où il n'y a pas de barre d'état, un état qui attend une action (suppressions en pause, synchro arrêtée ou mise en pause automatiquement, session expirée) s'affiche aussi par une **notification persistante** (toucher pour agir) et une **pastille rouge sur l'icône du ruban**. La notification revient à chaque retour sur l'application tant que l'état n'est pas résolu.

## Réglages

- **Compte** : e-mail, connexion/déconnexion, « Rester connecté sur cet appareil ». Se déconnecter efface la session enregistrée ; le vault reste lié.
- **Vault** : dossier distant lié, **Lier à nouveau** (oublie la liaison sur cet appareil puis rouvre l'écran de liaison ; aucun fichier supprimé), **Délier** (arrête la synchro et efface l'état de synchro de cet appareil ; ni le vault ni le Drive ne sont touchés), nom de l'appareil.
- **Synchro** : délai après une modification (5 à 3600 s, 30 s par défaut), fusion des notes modifiées sur deux appareils (désactivée : copie de conflit à la place), « Délai de confirmation des suppressions » (5 à 600 s, **15 s par défaut**, voir « Suppressions »), « Mettre en pause les suppressions massives » (**désactivé par défaut** ; activé, deux limites : un nombre de fichiers, 20 par défaut, et un pourcentage du vault, 5 % par défaut ; un champ vide n'est pas vérifié), « Synchroniser maintenant », « Suspendre la synchro sur cet appareil ».
- **Dossier de configuration** (`.obsidian/`) : six cases, **toutes décochées par défaut** et propres à chaque appareil : réglages, apparence, raccourcis, thèmes, plugins communautaires (code), réglages des plugins. Cocher « plugins (code) » demande une confirmation explicite : cela synchronise du **code exécutable**, qui tournerait sur chaque appareil lié. La disposition de l'espace de travail et les réglages d'Internxt Drive Sync ne sont jamais synchronisés.
- **Chemins exclus** : un motif par ligne, sans la casse (`*` dans un nom, `**` à toute profondeur, `?` un caractère ; un motif qui désigne un dossier exclut son contenu). Exclure un chemin l'**oublie** de la synchro, sans rien supprimer.

## Conflits, suppressions et archive

- **Fusion.** Une note `.md` modifiée sur deux appareils est fusionnée automatiquement si les modifications ne se chevauchent pas.
- **Copie de conflit.** Sinon (chevauchement, fichier binaire, fusion désactivée), votre version est gardée sous `nom (conflit <appareil> <aaaa-mm-jj HHmm>).ext` à côté du fichier. La vue **Conflits** (commande « Ouvrir les conflits », ou clic sur le compteur de la barre d'état) les liste, du plus récent au plus ancien, avec : ouvrir, côte à côte avec la note, mettre à la corbeille.
- **Archive distante.** Chaque version remplacée ou supprimée par la synchro est déplacée dans `.obsidx/archive/<aaaa-mm>/` sur le Drive (visible dans l'application web Internxt) et purgée après 90 jours, via la corbeille Internxt, qui la garde encore 30 jours avant de la supprimer définitivement. Pour récupérer une version, utilisez la commande **« Versions précédentes »** ou l'entrée **« Versions précédentes (Internxt Drive Sync) »** du menu d'un fichier : elle liste ses versions archivées (date, taille, appareil quand il est connu ; « probable » pour une version archivée par un autre appareil, retrouvée par son seul nom), en affiche un aperçu en lecture seule (notes) et la restaure, par-dessus le fichier (la version courante part à son tour dans l'archive) ou en copie `nom (version du <date>).ext`. Sur téléphone, les limites de taille de l'appareil s'appliquent. Si la synchro n'a pas pu s'exécuter (hors ligne, autre fenêtre en cours de synchro, synchro arrêtée), une notification « non restaurée » le dit : relancez la restauration. Une version dont Internxt n'indique pas la date de contenu est datée par sa date de dépôt sur le Drive. Vous pouvez aussi la copier depuis l'archive.
- **Suppressions.** Un fichier supprimé ailleurs suit ici le réglage « Fichiers supprimés » d'Obsidian (corbeille du système, `.trash/` ou suppression définitive), même si la note est ouverte : son onglet se ferme. Si ce réglage supprime définitivement, la note est retirée ici sans copie dans une corbeille locale ; sa dernière version synchronisée reste sur le Drive. Un fichier qu'Obsidian n'indexe pas va dans la corbeille du système, sinon dans `.trash/`. Un renommage l'emporte sur une suppression. Une suppression distante n'est appliquée qu'après deux lectures espacées du **délai de confirmation des suppressions** (15 s par défaut, réglable de 5 à 600 s) : les serveurs d'Internxt peuvent brièvement renvoyer un état périmé, et un fichier restauré de la corbeille entre-temps est conservé. Un délai plus long laisse plus de temps pour rattraper une suppression faite par erreur. Une suppression confirmée mais abandonnée sans rien avoir changé (la note a été modifiée juste avant, ou le cycle s'est interrompu avant de l'appliquer) garde sa confirmation, y compris pour un dossier : le cycle suivant n'attend pas un nouveau délai.
- **Dossiers.** Les dossiers sont synchronisés comme les fichiers, **même vides** : l'arborescence est identique sur tous les appareils. Un dossier créé ici (même vide) apparaît sur les autres appareils ; supprimer un dossier (ici, sur un autre appareil ou dans l'application web Internxt) le supprime partout avec son contenu (fichiers selon les règles ci-dessus, dossier vide dans la corbeille Internxt côté Drive ; ici, il n'est retiré que s'il est vraiment vide) ; renommer ou déplacer un dossier se propage en une seule opération, avec tout ce qu'il contient. **Le contenu l'emporte toujours** : un dossier supprimé d'un côté pendant qu'un fichier ou un dossier y est ajouté ailleurs est gardé ou recréé avec ce contenu ; un renommage l'emporte sur une suppression, même quand un appareil renomme ou déplace un dossier pendant qu'un autre le supprime : les fichiers déjà retirés par l'appareil qui supprimait reviennent de l'archive dans le dossier renommé, qui garde tout son contenu ; si le déplacement arrive sur le Drive juste après la mise à la corbeille du dossier, Internxt l'en sort, et le dossier revient partout ; si deux appareils renomment le même dossier en même temps, le premier nom arrivé sur le Drive gagne partout ; de même, si vous déplacez un dossier `a` dans `b` pendant qu'un autre appareil déplace `b` dans `a`, l'arborescence du Drive gagne et `a` revient à sa place ici. Si vous renommez ou déplacez un dossier puis créez un nouveau dossier du même nom à son ancienne place avant la synchro, le dossier renommé garde son identité et suit son déplacement, et le nouveau dossier est envoyé comme un nouveau dossier ; si Obsidian a été fermé entre-temps (le renommage n'a pas été vu par le plugin), le dossier présent à l'ancienne place est considéré comme le même dossier, sans perte ni doublon. Une note qui devient un dossier du même nom dans l'application web (par exemple `Projet.md` placé dans un nouveau dossier `Projet.md/`) suit ici aussi : elle passe un instant sous un nom temporaire, le temps que le dossier prenne sa place. Un dossier dont le déplacement attend un autre déplacement resté bloqué sur cet appareil (par exemple un dossier devenu illisible) est signalé dans le journal après deux synchros ; son contenu attend, rien n'est perdu ni dupliqué, et il suit dès que le blocage cesse. Une arborescence nouvelle (par exemple une note dans `a/b/c/`) arrive sur le Drive en une seule synchro : Internxt met parfois une à deux secondes à reconnaître un dossier tout juste créé, la synchro attend alors au plus quelques secondes au lieu de remettre l'envoi à la synchro suivante. De même, un renommage ou un déplacement d'un fichier ou d'un dossier tout juste envoyé ou créé (ici ou sur un autre appareil), ou vers un dossier tout juste créé, attend au plus quelques secondes, mais seulement tant qu'une relecture le trouve inchangé et à sa place : un renommage, une modification ou une suppression faite ailleurs entre-temps l'emporte, le fichier ou le dossier n'est jamais déplacé à l'aveugle. Le dossier de configuration (`.obsidian/`) n'est pas concerné. **Première synchro après la mise à jour :** les dossiers vides qui n'existent que sur le Drive (par exemple laissés par une ancienne version qui ne suivait pas les dossiers) sont recréés ici, et une notification les liste ; ceux qui n'existent qu'ici sont créés sur le Drive, sauf un dossier vide mis à la corbeille sur le Drive, qui est retiré ici. Supprimez ici ceux dont vous ne voulez plus : la suppression se propage.
- **Fichier et dossier de même nom sur le Drive.** Internxt accepte qu'un dossier porte exactement le nom d'un fichier voisin, et inversement (par exemple un dossier `Notes.md` à côté de la note `Notes.md`, ou `notes.md` et `Notes.md/` sur un Mac, Windows ou Android, qui ne distinguent pas les majuscules), mais un appareil ne peut pas garder les deux. La synchro **ignore alors les deux**, avec tout le contenu du dossier, et le signale par une notification et dans le journal : rien n'est renommé, supprimé ni mis à la corbeille, d'un côté comme de l'autre, et ce que vous avez déjà sur l'appareil reste tel quel (vos modifications attendent), même un dossier que vous avez vidé entre-temps. **Renommez l'un des deux dans l'application web Internxt** (ou mettez-en un à la corbeille) : la synchro reprend normalement, modifications comprises.
- **Garde-fou (désactivé par défaut).** Activé dans les réglages, si une synchro supprimerait plus de fichiers que les limites réglées en 24 h d'un même côté, elle se met en pause et demande confirmation (fenêtre listant les dossiers supprimés et les fichiers isolés ; commande « Examiner les suppressions en pause »). **Une confirmation par dossier supprimé** : elle couvre tout le contenu de ce dossier pendant 24 h, même si ses fichiers arrivent en plusieurs synchros, et rien d'autre. Les suppressions confirmées ne comptent pas dans la limite. Dans tous les cas, une première synchronisation ne supprime rien, et un dossier distant vidé ou un marqueur disparu arrêtent la synchro.
- **Marqueur supprimé.** Si le dossier distant du vault ou son dossier `.obsidx/` est mis à la corbeille ou supprimé dans Internxt, la synchro s'arrête avec un message. Restaurez-le depuis la corbeille Internxt, ou utilisez la commande **« Recréer le marqueur »** : elle recrée `.obsidx/vault.json` avec le même identifiant de vault, et les autres appareils reprennent sans rien changer. Si le dossier racine lui-même a disparu, il faut lier le vault à nouveau.
- **Éléments illisibles sur le Drive.** Un élément qu'Internxt renvoie sous une forme inattendue (par exemple un très ancien fichier sans nom en clair, déposé par une ancienne application Internxt) est ignoré et noté au journal (« élément du serveur … ignoré »). Il n'est jamais supprimé ni considéré comme supprimé : un dossier qui en contient n'est jamais mis à la corbeille, même s'il paraît vide dans le vault, et le reste du vault continue de se synchroniser. Si un fichier déjà synchronisé devient illisible côté Drive, il est laissé tel quel ici (noté au journal), sans bloquer les autres.
- **Journal.** La commande « Ouvrir le journal de synchro » montre les derniers cycles (nombres d'opérations, noms d'erreurs), en mémoire seulement, avec un bouton Copier. Ses lignes suivent la langue d'Obsidian : en français si Obsidian est en français, en anglais sinon.

## Sécurité et confidentialité

- **Offre requise (402).** La connexion passe par l'accès « CLI/rclone » d'Internxt (`/auth/cli/login/access`). Les offres qui n'incluent pas cet accès reçoivent une erreur **402**.
- **Le mnémonique est la clé de tous vos fichiers.** Il est déchiffré avec votre mot de passe au moment de la connexion ; quiconque l'obtient peut déchiffrer tout votre Drive.
- **Où vit la session.** Le mot de passe et le code 2FA ne sont jamais conservés. Avec « Rester connecté » (par défaut), le jeton et le mnémonique sont gardés dans le **stockage des secrets d'Obsidian** (`app.secretStorage`, Obsidian 1.11.4 et plus) ou, avant 1.11.4, chiffrés (AES-GCM) dans IndexedDB sous une clé non exportable, sur cet appareil seulement, sous une clé propre à cette installation du vault. Ils ne sont **jamais** écrits dans `data.json`, dans le vault, dans `.obsidx/`, dans le journal ni dans une notification : ils ne voyagent donc ni avec Obsidian Sync, ni avec git, ni avec une sauvegarde ou une copie du dossier du vault. Désactivé, la session reste en mémoire et disparaît à la fermeture d'Obsidian. Se déconnecter efface la session enregistrée (et, dans IndexedDB, la clé avec).
- **Limites (modèle de menace).** Jeton et mnémonique donnent le même accès que le mot de passe. Ce stockage ne protège pas contre un logiciel malveillant qui tourne sous votre compte, un appareil déverrouillé ou un téléphone rooté. La solidité du stockage des secrets au repos dépend d'Obsidian ; la sonde de plateforme vérifie qu'il n'écrit rien dans le vault.
- **Ce qui est synchronisé par appareil.** Le nom de l'appareil, « Rester connecté » et l'identifiant d'installation sont dans le stockage local d'Obsidian, pas dans `data.json` (que la case « réglages des plugins » peut synchroniser).
- **Renouvellement du jeton.** Le jeton est renouvelé à mi-vie et en cas de 401. S'il a expiré, la barre d'état affiche « se reconnecter ».
- **Serveurs contactés.** Uniquement l'API d'Internxt (`https://gateway.internxt.com`) et les URL de transfert signées (https) qu'elle renvoie. Aucune télémétrie, aucun autre service (voir « Avant d'installer »).
- **Chiffré de bout en bout :** le **contenu** des fichiers (AES-256-CTR, clé dérivée du mnémonique). **En clair chez Internxt :** les **noms** des fichiers et dossiers, l'arborescence, les tailles et les dates, comme avec les applications officielles.
- **Intégrité.** Le protocole d'Internxt n'authentifie pas le contenu chiffré : un serveur malveillant qui connaît le contenu d'un fichier pourrait le modifier sans être détecté. Raison de plus pour laisser décochée la synchronisation du code des plugins.
- **Noms distants refusés.** Un nom distant qui sortirait du vault (`..`, `.`, nom vide, `/` ou `\`), qui contient des caractères de contrôle ou bidirectionnels, ou qui dépasse 255 octets n'est jamais téléchargé : il est signalé.

## Sonde de plateforme

Avant de faire confiance au plugin sur un nouvel appareil (en particulier sur téléphone, et surtout sur iOS, jamais testé), lancez la commande **« Lancer la sonde de plateforme »**, de préférence après vous être connecté, dans un vault de test. Elle affiche un rapport copiable, une ligne `PASS`, `FAIL` ou `INCONCLUSIVE` par vérification :

- **V8** : l'en-tête `Date` du serveur est lisible (horloge serveur) ;
- **V10a/V10b** : comportement d'un renommage sur un fichier existant, et effet de `vault.process` sur la date de modification ;
- **casse** : le système de fichiers distingue-t-il les majuscules ;
- **P4** : IndexedDB et l'API Web Locks ;
- **P5** : une clé WebCrypto non exportable survit à un redémarrage (relancez la sonde après avoir redémarré l'application) ;
- **P6** : enregistrer un secret ne modifie aucun fichier du vault ni du dossier de configuration ;
- **P7** : un fichier écrit directement sur le disque apparaît dans l'index d'Obsidian ;
- **P8** : un fichier du vault se lit par plages (`Range`) ou en flux, sans contenu périmé après réécriture (attendu : `range` sur ordinateur, `stream` sur Android) ;
- **P9** : `appendBinary` (Obsidian 1.12.3) construit un fichier morceau par morceau ;
- **P10a/P10b** : `requestUrl` fait un GET à plages exact sur un shard ; un envoi en une seule partie de 20 Mo (la limite d'envoi sur mobile) est accepté, puis retéléchargé par plages et ajouté morceau par morceau à un fichier local. La ligne P10b indique les limites qui en découlent pour cet appareil (envoi, téléchargement).

P8, P9, P10a et P10b à `PASS` ensemble ouvrent les transferts par morceaux sur cet appareil (téléchargement jusqu'à la taille maximale des fichiers ; envoi jusqu'à 20 Mo sur mobile, 100 Mio − 1 octet sur ordinateur, puis, à partir de 100 Mio, en plusieurs parties) ; sinon le plugin garde la limite de 20 Mo sur mobile, 100 Mio − 1 octet sur ordinateur. Entre 20 Mo et 100 Mio, rien n'est envoyé depuis un téléphone.

Les fichiers de la sonde sont créés sous `.obsidx/probe/` ou nommés `obsidx-probe-*` et supprimés à la fin. Le test P6 écrit un seul secret, `obsidx-probe`, vidé ensuite : Obsidian ne permet pas à un plugin de supprimer un secret, il reste donc visible, vide, dans la liste des secrets (les anciennes versions de la sonde laissaient des `obsidx-probe-<code>` ; vous pouvez les supprimer depuis cette liste). Le rapport ne contient ni jeton, ni e-mail, ni identifiant, ni contenu de fichier : envoyez-le tel quel avec un rapport de bug.

La commande « Lancer l'autotest Internxt » est réservée au développement : elle crée puis met à la corbeille un dossier `obsidx-poc-…` à la racine du Drive (utilisez un compte de test).

## Développement

Le code sous `src/` n'utilise aucun module Node (`fs`, `crypto`, `Buffer`…) ni axios. La crypto repose sur WebCrypto, `@noble/hashes` et `@scure/bip39`, et tout le HTTP passe par un transport injectable : `requestUrl` d'Obsidian dans le plugin, `fetch` dans les tests et les scripts. Le moteur de synchronisation (`src/sync/`) est décrit par `docs/SYNC_DESIGN.md` ; seul `src/plugin/` importe `obsidian`.

```bash
npm install
npm test            # tests (vitest, serveur et vault simulés, aucun accès réseau)
npm run typecheck   # tsc sur src/ (config mobile) puis sur tests + scripts (config Node)
npm run build       # produit main.js
npm run qa          # tous les contrôles, voir plus bas
```

### Tester le client contre un vrai compte : `npm run poc`

Le script demande l'e-mail, le mot de passe (saisie masquée) et, si le compte l'exige, le code 2FA, puis affiche `PASS`/`FAIL` pour chaque étape (connexion, liste, création de dossier, envoi, téléchargement, remplacement, renommage, déplacement, delta, mise à la corbeille du dossier de test). `npm run poc -- --download <uuid>` affiche le nom, la taille et le SHA-256 d'un fichier envoyé depuis l'application web. `npm run probe` exécute les sondes serveur (V1 à V7 ; V9 : déplacement avec renommage en un appel ; V11 ; V12 : GET à plages, refus attendu de l'envoi en plusieurs parties sous 100 Mio, envoi en une partie à la place ; V13 : renommage, déplacement et conflits de noms de dossiers ; V15 : renommage et déplacement d'un dossier à la corbeille ; V16 : fichier et dossier homonymes dans les autres sens) décrites au §11 du document de conception. `--large` ajoute V14 (envoi en plusieurs parties de 101 Mio) ; `--only=V9,V15,V16` n'exécute que les sondes nommées. Tout est créé dans un dossier `obsidx-probe-<horodatage>` mis à la corbeille à la fin.

## Qualité (QA)

Chaque modification passe par les mêmes contrôles, en local (hooks git) comme sur GitHub (CI).

| Commande | Rôle |
| --- | --- |
| `npm run format` / `format:check` | Prettier (tabulations, 120 colonnes ; JSON/YAML en 2 espaces). Le Markdown n'est pas reformaté. |
| `npm run lint` / `lint:fix` | ESLint, zéro avertissement toléré (voir ci-dessous). |
| `npm run typecheck` | TypeScript 7 sur `src/` (config mobile) puis sur tests + scripts (config Node). |
| `npm test` | Vitest. |
| `npm run test:coverage` | Vitest + couverture v8 avec seuils (rapport HTML dans `coverage/`). |
| `npm run build` | Typecheck de `src/` puis bundle `main.js`. |
| `npm run knip` | Fichiers, exports et dépendances inutilisés. |
| `npm run audit` | `npm audit --audit-level=moderate`. |
| `npm run security` | Gitleaks, OSV-Scanner, Semgrep et zizmor (voir ci-dessous). |
| `npm run qa` | `format:check` + `lint` + `typecheck` + `test:coverage` + `build` + `knip`. |
| `npm run qa:full` | `qa` + `audit` + `security`. |

### Règles ESLint (`eslint.config.mjs`)

- **Tout le code** : `typescript-eslint` `strictTypeChecked` + `stylisticTypeChecked` (avec le *project service*), tri des imports (`simple-import-sort`), et chaque `eslint-disable` doit nommer sa règle et donner sa raison (`-- …`).
- **`src/`** (livré dans `main.js`, donc aussi sur mobile) : interdits de Node (`node:*`, `fs`, `crypto`, `buffer`, `path`… et les globales `Buffer`, `process`…), d'`axios`, et d'`obsidian` hors de `src/plugin/` ; règles de sécurité `eslint-plugin-security`, `@microsoft/eslint-plugin-sdl` et `eslint-plugin-no-unsanitized` ; pas de *lookbehind* dans les regex (iOS).
- **`src/plugin/`** : les règles officielles des plugins communautaires Obsidian (`eslint-plugin-obsidianmd`).
- **`test/`** : règles Vitest. `obsidian` reste interdit hors de `src/plugin/` partout.

Chaque exception à une règle est commentée dans la configuration avec sa justification.

### Hooks git (`simple-git-hooks` + `lint-staged`)

Installés par `npm install` (script `prepare`) ou par `npx simple-git-hooks` :

- **pre-commit** : sur les fichiers indexés, `eslint --fix` puis `prettier --write`, puis les tests Vitest liés (`vitest related`), puis `npm run typecheck` sur tout le projet ;
- **pre-push** : `npm run qa:full`.

En cas d'urgence seulement : `SKIP_SIMPLE_GIT_HOOKS=1 git commit …`. La CI refera les contrôles.

### Outils de sécurité locaux

`npm run security` (`scripts/security.sh`) cherche les outils dans `~/.local/share/obsidx-qa` (variable `OBSIDX_QA_HOME`), puis dans le `PATH` :

- `bin/gitleaks` : secrets dans l'arbre de travail et l'historique git (`.gitleaks.toml` : règles par défaut et quelques exceptions documentées, comme les vecteurs de test) ;
- `bin/osv-scanner` : vulnérabilités connues dans `package-lock.json` ;
- `venv/bin/semgrep` : analyse statique (`p/typescript`, `p/javascript`, `p/secrets`, `p/security-audit`) ;
- `venv/bin/zizmor` : audit de sécurité des workflows GitHub Actions.

Un outil absent est sauté, et le script affiche comment l'installer.

### CI GitHub

- `.github/workflows/ci.yml` : `npm ci` puis `npm run qa` sous Node 22 et 24 (Linux), les tests sous Windows et macOS, et publication du rapport de couverture en artefact.
- `.github/workflows/security.yml` : à chaque push et PR, et chaque lundi : `npm audit`, OSV-Scanner, Gitleaks et Semgrep. La *dependency review* ne tourne sur les PR que si le dépôt est public, car elle exige GitHub Advanced Security sur un dépôt privé.
- `.github/workflows/release.yml` : publication d'une release GitHub à chaque tag de version (voir « Publier une version »).
- `.github/dependabot.yml` : mises à jour npm et GitHub Actions chaque semaine, seulement pour les versions publiées depuis au moins 7 jours.

Toutes les actions sont épinglées par SHA de commit et les permissions sont réduites à `contents: read`, sauf le job de publication des releases (`contents: write`).

### Publier une version (release)

La version vit à trois endroits qui doivent rester identiques : `package.json`, `manifest.json` (lu par Obsidian et BRAT) et `versions.json` (version → version minimale d'Obsidian). `npm version` les met à jour ensemble : le script `version` (`version-bump.mjs`) recopie la version dans `manifest.json` et l'ajoute à `versions.json` (sauf pour une pré-version), puis npm crée le commit et le tag. Le tag est la version **sans préfixe `v`** (`.npmrc` : `tag-version-prefix=""`), comme l'exigent Obsidian et BRAT.

```bash
npm version patch          # 0.1.0 → 0.1.1 (ou minor, major, ou une version exacte : npm version 1.0.0-beta.1)
git push --follow-tags     # pousse le commit et le tag : le workflow Release publie la version
```

`.github/workflows/release.yml` se déclenche sur un tag `X.Y.Z` ou `X.Y.Z-suffixe` : il vérifie que le tag est égal aux versions de `manifest.json` et `package.json` (sinon échec), lance `npm ci` puis `npm run qa`, construit `main.js`, puis crée la release GitHub avec `main.js`, `manifest.json`, `styles.css` et `SHA256SUMS`, et des notes listant les commits depuis le tag précédent. Un tag avec suffixe (`1.2.3-beta.1`) donne une *pre-release*, que BRAT peut suivre. Seul le job de publication a `contents: write` (avec le `GITHUB_TOKEN`), et le build n'utilise pas le cache npm, pour qu'un cache empoisonné ne puisse pas atteindre une release.

### Versions retenues volontairement

- **TypeScript** : `typecheck` et `build` utilisent TypeScript 7 (paquet `typescript7`). `typescript-eslint` a besoin de l'API JavaScript de TypeScript, que la version 7 (native) ne fournit pas : le paquet `typescript` reste donc en 6.0, uniquement pour ESLint.
- **ESLint 9** : `eslint-plugin-obsidianmd` et ses dépendances ne supportent pas encore ESLint 10. Dependabot ignore ces deux montées de version majeure.

## Licence et crédits

Licence MIT, voir [LICENSE](LICENSE). Le client Internxt de `src/internxt/` est porté depuis [`internxt/rclone-adapter`](https://github.com/internxt/rclone-adapter) (Go, MIT, © 2025 StarHack et Internxt), avec quelques parties tirées de [`@internxt/sdk`](https://github.com/internxt/sdk) et [`@internxt/lib`](https://github.com/internxt/lib) (MIT, © 2021 Internxt). Là où il diffère de la CLI officielle ou de `@internxt/sdk`, c'est le comportement de l'adaptateur Go qui est suivi, et l'écart est signalé en commentaire dans le code. Bibliothèques incluses dans `main.js` : [`@noble/hashes`](https://github.com/paulmillr/noble-hashes), [`@scure/bip39`](https://github.com/paulmillr/scure-bip39) et [`node-diff3`](https://github.com/bhousel/node-diff3) (toutes MIT). Mentions complètes : [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
