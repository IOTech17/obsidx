# Internxt Drive Sync 0.0.1 : guide de bêta-test (Linux + Android)

Ce guide sert à tester le plugin sur un **vault de test** et un **dossier Internxt de test**. Ne l'installez pas sur votre vrai vault et ne le liez pas à un dossier Internxt qui contient de vraies données.

Fichiers à installer, tous à la racine du dépôt (`<repo>` ci-dessous) :

- `main.js` (le build de production, environ 207 Ko)
- `manifest.json`
- `styles.css`

---

## 0. Préparer le test

1. Dans l'interface web d'Internxt, vérifiez qu'il n'existe **pas** de dossier `/Obsidian/obsidx-test`. Le plugin le créera.
2. Gardez l'onglet Internxt ouvert pendant tout le test : vous y regarderez le contenu de `/Obsidian/obsidx-test` et sa corbeille.
3. Donnez le même nom, **`obsidx-test`**, au vault de test sur les deux appareils. Le dossier distant proposé par défaut sera alors `/Obsidian/obsidx-test` des deux côtés.
4. Choisissez un nom pour chaque appareil, par exemple `Linux` et `Pixel`. Ce nom apparaît dans le nom des copies de conflit.

---

## 1. Installer sur Linux (desktop)

1. Dans Obsidian, ouvrez « Ouvrir un autre coffre » puis « Créer un nouveau coffre ». Nommez-le `obsidx-test`, par exemple dans `~/ObsidianTest/`.
2. Créez quelques notes, par exemple `Accueil.md`, `Projets/Idée.md` et une note avec une image collée.
3. Fermez Obsidian, puis copiez le plugin :
   ```bash
   VAULT=~/ObsidianTest/obsidx-test
   mkdir -p "$VAULT/.obsidian/plugins/obsidx"
   cp <repo>/{main.js,manifest.json,styles.css} "$VAULT/.obsidian/plugins/obsidx/"
   ```
4. Rouvrez Obsidian sur ce vault. Allez dans Paramètres, puis Plugins communautaires. Désactivez le mode restreint si on vous le demande, puis activez **Internxt Drive Sync**.
5. La barre d'état (en bas à droite) doit afficher `Internxt Drive Sync : déconnecté`.
6. Ouvrez la console développeur (Ctrl+Maj+I, onglet Console) et laissez-la ouverte pendant tout le test. Notez toute erreur rouge qui mentionne `obsidx`.

## 2. Se connecter et lier (Linux en premier)

1. Ouvrez la palette de commandes (Ctrl+P) et lancez **Internxt Drive Sync : Se connecter à Internxt**. Entrez l'e-mail, le mot de passe et le code 2FA si votre compte en demande un. Laissez « Rester connecté sur cet appareil » coché.
   - Attendu : la notice de connexion réussie. Le mot de passe n'apparaît nulle part.
2. Lancez **Internxt Drive Sync : Lier ce vault à Internxt**.
   - Nom de l'appareil : `Linux`.
   - Dossier distant : `/Obsidian/obsidx-test` (c'est la valeur par défaut).
   - Cliquez sur **Vérifier**. Attendu : « Ce dossier n'existe pas encore ; il sera créé. »
   - Cliquez sur **Lier**.
3. Attendu :
   - la notice « vault lié à /Obsidian/obsidx-test » ;
   - la barre d'état passe par `synchro…` puis affiche `Internxt Drive Sync : à jour` ;
   - côté Internxt web, `/Obsidian/obsidx-test` contient vos notes et un dossier `.obsidx` avec `vault.json` ;
   - le dossier `.obsidian` n'a **pas** été envoyé (toutes ses cases sont décochées par défaut).

## 3. Sonde de plateforme sur Linux

1. Restez connecté et lancez **Internxt Drive Sync : Lancer la sonde de plateforme**.
2. Une fenêtre affiche le rapport. Cliquez sur **Copier** et collez-le dans votre retour, sous le titre « Sonde Linux, 1er passage ».
3. Fermez puis rouvrez complètement Obsidian, et relancez la sonde. Collez ce rapport sous « Sonde Linux, 2e passage ». Le 2e passage est nécessaire : le test P5 vérifie qu'une clé survit à un redémarrage.

Le rapport ne contient ni jeton, ni e-mail, ni contenu de fichier. Vérifiez-le quand même avant de l'envoyer.

---

## 4. Installer sur Android (adb, USB)

Prérequis : le débogage USB est activé sur le téléphone (Options pour les développeurs), et `adb devices` liste bien le téléphone.

1. Sur le téléphone, ouvrez Obsidian et créez un nouveau vault `obsidx-test`. Placez-le dans le **stockage partagé** (par exemple `Documents`), pas dans le stockage privé de l'application : adb ne peut pas écrire dans le dossier privé sur Android 11 et plus.
2. Laissez ce vault **vide**. Il recevra les notes du Linux.
3. Fermez Obsidian (balayez l'application hors des applications récentes).
4. Depuis le PC, trouvez le dossier du vault puis copiez le plugin :
   ```bash
   adb shell ls /sdcard/Documents/            # le dossier obsidx-test doit apparaître
   V=/sdcard/Documents/obsidx-test
   adb shell mkdir -p "$V/.obsidian/plugins/obsidx"
   cd <repo>
   adb push main.js manifest.json styles.css "$V/.obsidian/plugins/obsidx/"
   adb shell ls -l "$V/.obsidian/plugins/obsidx/"
   ```
   Adaptez `V` si le vault est ailleurs.
5. Rouvrez Obsidian sur le téléphone. Allez dans Paramètres, puis Plugins communautaires, désactivez le mode restreint et activez **Internxt Drive Sync**.
6. Sur mobile, il n'y a pas de barre d'état. L'état s'affiche dans l'infobulle de l'icône de synchro du ruban et dans les notices. Les commandes se lancent depuis la palette (bouton de commande, ou balayage vers le bas selon votre configuration).

## 5. Se connecter et lier sur Android

1. Lancez **Internxt Drive Sync : Se connecter à Internxt** (même compte).
2. Lancez **Internxt Drive Sync : Lier ce vault à Internxt**.
   - Nom de l'appareil : `Pixel`.
   - Dossier distant : `/Obsidian/obsidx-test`.
   - Cliquez sur **Vérifier**. Attendu : « Ce dossier contient un vault synchronisé : cet appareil le rejoint… »
   - Cliquez sur **Lier**.
3. Attendu : les notes du Linux arrivent sur le téléphone, images comprises, et aucune copie de conflit n'est créée.

## 6. Sonde de plateforme sur Android

Faites comme au point 3 : lancez la sonde, copiez le rapport, tuez l'application, rouvrez-la et relancez la sonde. Collez les deux rapports sous « Sonde Android, 1er passage » et « Sonde Android, 2e passage ».

Si le bouton **Copier** ne fonctionne pas sur mobile, faites des captures d'écran du rapport.

---

## 7. Tests manuels

Pour chaque test, notez **OK** ou **KO**. Pour un KO, notez ce que vous avez vu.

Rappels sur les délais :

- une synchro démarre **30 s après la dernière modification** ;
- une autre démarre **10 s après le lancement** d'Obsidian ;
- une autre démarre au **retour au premier plan** sur mobile ;
- vous pouvez toujours forcer une synchro avec **Internxt Drive Sync : Synchroniser maintenant** ou l'icône du ruban.

Pour aller plus vite, faites « Synchroniser maintenant » sur l'appareil source, puis sur l'appareil cible.

### A. Modifications simples
| # | Action | Attendu |
|---|--------|---------|
| A1 | Linux : modifiez `Accueil.md`, attendez environ 35 s | Le fichier est mis à jour dans Internxt web, puis sur Android après une synchro |
| A2 | Android : créez `Mobile.md` | Il apparaît sur Linux |
| A3 | Linux : collez une image dans une note | L'image et la note arrivent sur Android |
| A4 | Linux : tapez du texte en continu pendant plus de 30 s | Pas de synchro pendant la frappe ; une synchro environ 30 s après la dernière touche |

### B. Renommages et déplacements
| # | Action | Attendu |
|---|--------|---------|
| B1 | Linux : renommez `Mobile.md` en `Mobile renommé.md` | Renommé sur Android, sans doublon |
| B2 | Android : déplacez une note dans un autre dossier | Déplacée sur Linux |
| B3 | Linux : renommez un dossier qui contient des notes | Le dossier renommé arrive sur Android avec son contenu |
| B4 | Paramètres Internxt Drive Sync sur Linux : ajoutez `Privé` dans « Chemins exclus ». Créez le dossier `Privé` et déplacez-y une note synchronisée, puis attendez environ 35 s **sans rien toucher d'autre** | Une synchro se lance d'elle-même. Dans Internxt, la note quitte son dossier et va dans l'archive `.obsidx/archive/<aaaa-mm>/`. Elle disparaît d'Android et reste dans `Privé` sur Linux |

### C. Suppressions
| # | Action | Attendu |
|---|--------|---------|
| C1 | Linux : supprimez une note | Dans Internxt, elle est déplacée dans l'archive `/Obsidian/obsidx-test/.obsidx/archive/<aaaa-mm>/`. Sur Android, elle part dans la corbeille Obsidian (ou celle du système). Elle n'est jamais détruite définitivement |
| C2 | Linux : supprimez une note **ouverte** sur Android | Sur Android, la note se ferme et part dans la corbeille Obsidian, sans erreur |
| C3 | Android : renommez une note. Avant toute synchro, supprimez-la sur Linux. Puis synchronisez les deux | Le renommage gagne : la note existe sous son nouveau nom des deux côtés |
| C4 | Linux : supprimez d'un coup un dossier de plus de 20 notes (créez-le pour l'occasion et synchronisez-le d'abord) | Pas de suppression immédiate. La barre d'état affiche `⚠ en pause (confirmation requise)` et une fenêtre « Confirmer les suppressions » donne le nombre de fichiers. Cliquez « Plus tard » : rien n'est supprimé. Relancez **Examiner les suppressions en pause** puis cliquez « Supprimer ces fichiers » : la suppression se fait |

### D. Conflits
| # | Action | Attendu |
|---|--------|---------|
| D1 | Mode avion sur Android. Modifiez la **ligne 1** d'une note sur Android et la **dernière ligne** de la même note sur Linux. Synchronisez Linux, coupez le mode avion, synchronisez Android, puis Linux | Les deux modifications sont fusionnées, sans copie de conflit |
| D2 | Même chose, mais en modifiant **la même ligne** des deux côtés | Une copie `note (conflit <appareil> <date heure>).md` est créée. Les deux textes sont conservés. La barre d'état sur Linux affiche « 1 conflit ». **Internxt Drive Sync : Ouvrir les conflits** liste la copie |
| D3 | Désactivez « Fusionner les notes modifiées sur deux appareils » sur un appareil, puis refaites D1 | Une copie de conflit au lieu d'une fusion |

### E. Hors ligne, mobile, redémarrage
| # | Action | Attendu |
|---|--------|---------|
| E1 | Linux : coupez le réseau, modifiez une note, puis faites « Synchroniser maintenant » | La barre d'état affiche `Internxt Drive Sync : hors ligne`, sans fenêtre d'erreur. Rétablissez le réseau : la synchro repart seule |
| E2 | Linux : coupez le réseau **puis** lancez Obsidian | Juste après le lancement, la barre d'état affiche `en attente de la première synchro`, jamais « à jour ». Environ 10 s plus tard, elle affiche `hors ligne` |
| E3 | Android : modifiez une note puis **tuez** l'application tout de suite (balayage dans les applications récentes, avant 30 s). Rouvrez-la | Environ 10 s après l'ouverture, la modification est envoyée. Vérifiez-le sur Linux |
| E4 | Android : modifiez une note sur Linux et synchronisez. Sur Android, Obsidian est en arrière-plan depuis plus de 30 s : ramenez-le au premier plan | Une synchro se lance environ 2 s plus tard et la note est à jour |
| E5 | Android : tuez l'application pendant une synchro (par exemple pendant l'arrivée de plusieurs images). Rouvrez-la | Aucun fichier `.obsidx-tmp` ne reste visible, aucun fichier n'est perdu ou dupliqué, et la synchro reprend |
| E6 | Linux : fermez et rouvrez Obsidian | Vous êtes toujours connecté (le mot de passe n'est pas redemandé) et la synchro reprend |

### F. Session et liaison
| # | Action | Attendu |
|---|--------|---------|
| F1 | Linux : lancez **Internxt Drive Sync : Se déconnecter d'Internxt** | La barre d'état affiche `déconnecté` et les modifications ne sont plus envoyées. Reconnectez-vous : la synchro reprend |
| F2 | Déconnecté, ouvrez Paramètres Internxt Drive Sync et cliquez « Lier à nouveau » | La notice « connectez-vous d'abord » s'affiche, et le vault reste lié (Paramètres affiche toujours `/Obsidian/obsidx-test`) |
| F3 | Connecté et lié, lancez **Internxt Drive Sync : Lier ce vault à Internxt** | La confirmation « Lier à nouveau ce vault ? » s'affiche. Cliquez « Annuler » : rien ne change |
| F4 | Dans la fenêtre de liaison (via « Lier à nouveau »), entrez `/Obsidian/obsidx-test/Sous-dossier` puis cliquez **Vérifier** | Le message « Ce dossier se trouve dans un autre vault synchronisé… » s'affiche et le bouton **Lier** reste grisé. Fermez la fenêtre, puis reliez à `/Obsidian/obsidx-test` |
| F5 | Dans Internxt web, mettez le fichier `/Obsidian/obsidx-test/.obsidx/vault.json` à la corbeille, puis synchronisez sur Linux | La synchro s'arrête avec un message clair. Lancez **Internxt Drive Sync : Recréer le marqueur** et confirmez : la synchro reprend, sans aucune suppression |

### G. Dossier de configuration (facultatif)
| # | Action | Attendu |
|---|--------|---------|
| G1 | Linux : cochez « Raccourcis clavier », modifiez un raccourci, puis synchronisez les deux appareils | Le raccourci arrive sur Android si la case y est aussi cochée |
| G2 | Linux : cochez « Plugins communautaires (code) » | Une fenêtre d'avertissement sur le code exécutable s'affiche. « Annuler » laisse la case décochée |

---

## 8. Ce qu'il faut me renvoyer

1. Les **4 rapports de sonde** (Linux et Android, 1er et 2e passage).
2. Le **tableau A à G** avec OK ou KO, et une description pour chaque KO : appareil, action, ce que vous attendiez, ce que vous avez vu.
3. Le **journal de synchro** de chaque appareil, ouvert avec **Internxt Drive Sync : Ouvrir le journal de synchro** puis copié. Il ne contient que des compteurs et des noms d'erreur.
4. Les **erreurs rouges** de la console développeur sur Linux. Sur Android, si possible, branchez le téléphone en USB, ouvrez `chrome://inspect` dans Chrome sur le PC, inspectez la WebView d'Obsidian et copiez les erreurs de la console.
5. Des **captures d'écran** des notices ou fenêtres inattendues.
6. Les versions : Obsidian sur chaque appareil (Paramètres, À propos), la version d'Android et le modèle du téléphone.

Avant d'envoyer quoi que ce soit, vérifiez qu'aucun texte ne contient votre mot de passe, votre phrase mnémonique ou un jeton. Le plugin ne doit jamais les afficher. Si vous en voyez un quelque part, signalez-le en priorité.

## 9. Nettoyage après le test

1. Sur chaque appareil, lancez **Internxt Drive Sync : Délier ce vault**, puis **Internxt Drive Sync : Se déconnecter d'Internxt**.
2. Dans Internxt web, supprimez `/Obsidian/obsidx-test` si vous n'en avez plus besoin.
