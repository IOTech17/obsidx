/**
 * UI strings, English and French. The language follows Obsidian's (`getLanguage()`, passed in by the plugin so
 * this module stays free of the `obsidian` import and testable); anything but French falls back to English.
 * Every string shown to the user (notices, settings, modals, command names, status, sync log lines) goes through `t`.
 * Messages never embed secrets: variables are counts, paths, names and fixed reasons only.
 */

const en = {
	// Commands.
	"cmd.sync-now": "Sync now",
	"cmd.login": "Log in to Internxt",
	"cmd.link": "Link this vault to Internxt",
	"cmd.recreate-marker": "Recreate the marker",
	"cmd.review-paused-deletions": "Review paused deletions",
	"cmd.open-conflicts": "Open conflicts",
	"cmd.open-log": "Open sync log",
	"cmd.run-platform-probe": "Run platform probe",
	"cmd.logout": "Log out of Internxt",
	"cmd.unlink": "Unlink this vault",
	"cmd.self-test": "Run Internxt self-test",
	"cmd.versions": "Previous versions",
	"cmd.suspend": "Suspend sync",
	"cmd.resume": "Resume sync",
	"ribbon.sync": "Internxt Drive Sync: sync now",

	// Status bar and ribbon tooltip (§9).
	"status.signed-out": "Internxt Drive Sync: logged out",
	"status.unlinked": "Internxt Drive Sync: not linked",
	"status.starting": "Internxt Drive Sync: waiting for the first sync",
	"status.idle": "Internxt Drive Sync: up to date",
	"status.syncing": "Internxt Drive Sync: syncing {done}/{total}",
	"status.syncing-start": "Internxt Drive Sync: syncing…",
	"status.paused": "⚠ Internxt Drive Sync: paused (confirmation required)",
	"status.stopped": "⚠ Internxt Drive Sync: remote vault not found",
	"status.auth": "⚠ Internxt Drive Sync: reconnect",
	"status.offline": "Internxt Drive Sync: offline",
	"status.error": "⚠ Internxt Drive Sync: error",
	"status.suspended": "⏸ Internxt Drive Sync: sync suspended",
	"status.suspended-anomaly": "⚠ Internxt Drive Sync: paused (unexpected server answer)",
	"status.conflicts": "{count} conflicts",
	"status.conflict-one": "1 conflict",

	// Notices.
	"notice.login-ok": "Internxt Drive Sync: connected to Internxt.",
	"notice.logged-out": "Internxt Drive Sync: logged out. The vault stays linked.",
	"notice.session-expired": "Internxt Drive Sync: your Internxt session expired. Log in again to resume sync.",
	"notice.email-missing": "Internxt Drive Sync: set your Internxt email in the settings first.",
	"notice.login-first": "Internxt Drive Sync: log in to Internxt first.",
	"notice.link-first": "Internxt Drive Sync: link this vault to Internxt first.",
	"notice.conflicts": "Internxt Drive Sync: {count} conflict copies created. Open the conflicts view to review them.",
	"notice.merged": "Internxt Drive Sync: merged changes from another device into {path}.",
	"notice.merged-many":
		"Internxt Drive Sync: {count} notes merged with changes from another device. See the sync log.",
	"notice.folders-recreated":
		"Internxt Drive Sync: {count} empty folders that existed only on Internxt were recreated here ({paths}). Folders now sync: deleting one here deletes it on every device.",
	"notice.file-folder-collision":
		"Internxt Drive Sync: a file and a folder have the same name on Internxt ({paths}). A device cannot hold both, so both are skipped and nothing is deleted. Rename one of them in Internxt to resume their sync.",
	"notice.error": "Internxt Drive Sync: sync failed and will retry later. See the sync log for details.",
	"notice.suspended": "Internxt Drive Sync: sync is suspended on this device. Use Resume sync to sync again.",
	"notice.resumed": "Internxt Drive Sync: sync resumed.",
	"notice.busy": "Internxt Drive Sync: a sync is already running.",
	"notice.stopped.root-missing":
		"Internxt Drive Sync: the remote vault folder is missing in Internxt. Restore it from the Internxt trash, or link this vault again.",
	"notice.stopped.root-emptied":
		"Internxt Drive Sync: the remote vault folder is empty in Internxt. Restore its files from the Internxt trash, or link this vault again.",
	"notice.stopped.marker":
		"Internxt Drive Sync: the remote vault cannot be found or its .obsidx folder was deleted in Internxt. Restore it from the Internxt trash, or use the command “Recreate the marker”.",
	"notice.marker-recreated": "Internxt Drive Sync: marker recreated, sync resumes.",
	"notice.linked": "Internxt Drive Sync: vault linked to {root}.",
	"notice.unlinked": "Internxt Drive Sync: vault unlinked. The files in Internxt were not touched.",
	"notice.copied": "Copied to the clipboard.",
	"notice.marker-not-linked":
		"Internxt Drive Sync: this device has no sync state for this vault, so the marker cannot be recreated from here. Link this vault again from the settings.",
	"notice.marker-foreign":
		"Internxt Drive Sync: the remote folder holds the marker of another vault. Nothing was changed.",
	"notice.marker-root-missing":
		"Internxt Drive Sync: the remote vault folder itself is gone. Restore it from the Internxt trash, or link this vault again.",
	"notice.selftest-start": "Internxt Drive Sync: self-test started…",
	"notice.selftest-ok": "Internxt Drive Sync: self-test passed.",
	"notice.selftest-failed": "Internxt Drive Sync: self-test failed, see the developer console.",
	"notice.probe-running": "Internxt Drive Sync: platform probe running…",

	// Login modal.
	"login.title": "Connect to Internxt",
	"login.email": "Email",
	"login.password": "Password",
	"login.password-desc": "Used once to log in, never saved.",
	"login.tfa": "2FA code",
	"login.tfa-desc": "Only if two-factor authentication is enabled.",
	"login.remember": "Stay logged in on this device",
	"login.remember-desc":
		"Keeps the session in Obsidian's secret storage on this device only. It never goes into the vault or the plugin settings.",
	"login.submit": "Log in",
	"login.busy": "Logging in…",
	"login.tfa-required": "This account needs a 2FA code.",
	"login.bad-credentials": "Wrong email, password or 2FA code.",
	"login.failed": "Login failed. Check your connection and try again.",

	// Generic buttons.
	"button.cancel": "Cancel",
	"button.confirm": "Confirm",
	"button.close": "Close",
	"button.copy": "Copy",
	"button.open": "Open",
	"button.compare": "Side by side",
	"button.trash": "Move to trash",
	"button.refresh": "Refresh",

	// Plugin-code confirmation (§8).
	"plugins.title": "Sync plugin code?",
	"plugins.body1":
		"This syncs community plugins: their code (main.js), manifests and the list of enabled plugins. Plugin code is executable and runs with full access to your vault and your device.",
	"plugins.body2":
		"Any device linked to this vault, or anyone who can write to your Internxt Drive, could then install or change code that runs here. Only enable this if you trust every device linked to this vault.",
	"plugins.confirm": "Sync plugin code",

	// Mass-delete pause (§6).
	"massdelete.title": "Confirm deletions",
	"massdelete.body":
		"This sync would delete more files than your safety limits allow within 24 hours. Nothing was deleted yet.",
	"massdelete.unit.folder": "Folder {path}, with everything in it ({count} files so far)",
	"massdelete.unit.file": "File: {paths}",
	"massdelete.unit.files": "{count} files: {paths}",
	"massdelete.unit.other-file": "Other file: {paths}",
	"massdelete.unit.other-files": "{count} other files: {paths}",
	"massdelete.more": "{paths} and {count} more",
	"massdelete.scope":
		"Confirming covers each listed folder entirely, including its files that later syncs delete within 24 hours, and nothing outside this list.",
	"massdelete.side.local":
		"On this device: {planned} files to move to the trash ({recent} already in the last 24 h, threshold {threshold}).",
	"massdelete.side.remote":
		"In Internxt: {planned} files to move to the trash ({recent} already in the last 24 h, threshold {threshold}).",
	"massdelete.restore":
		"Deleted files can be restored from the trash (the vault trash or the system trash here, the Internxt trash for the remote).",
	"massdelete.confirm": "Delete these files",
	"massdelete.later": "Not now",

	// Persistent alerts, also on mobile where there is no status bar.
	"attention.paused": "⚠ Internxt Drive Sync: deletions are waiting for your confirmation. Tap to review them.",
	"attention.auth": "⚠ Internxt Drive Sync: your Internxt session expired. Tap to log in again.",
	"attention.anomaly":
		"⚠ Sync paused automatically: the Internxt server answered in a way this version does not understand ({detail}). Nothing more was changed after that answer. Check for a plugin update, then tap to resume.",
	"resume.title": "Resume sync?",
	"resume.body": "Sync is suspended on this device. Resuming runs a sync now.",
	"resume.body-anomaly":
		"Sync was paused automatically: the Internxt server answered in a way this version does not understand ({detail}). Resume only after checking for an Internxt Drive Sync update; if the answer comes back, sync pauses again.",
	"resume.confirm": "Resume",

	// Recreate marker (§6).
	"marker.title": "Recreate the marker?",
	"marker.body":
		"This recreates the .obsidx folder and its marker in the remote vault folder, with the same vault identifier, so the other devices resume without any change. Only do this if the remote folder is really the one of this vault.",
	"marker.confirm": "Recreate the marker",

	// Relink / unlink (integration plan §4).
	"relink.title": "Link this vault again?",
	"relink.body":
		"Sync stops and the link to the remote folder is forgotten on this device. No file is deleted: the next sync merges this vault with the chosen remote folder.",
	"unlink.title": "Unlink this vault?",
	"unlink.body":
		"Sync stops on this device and its sync state is erased. No file is deleted, neither here nor in Internxt.",
	"unlink.confirm": "Unlink",

	// Link modal (integration plan §4).
	"link.title": "Link this vault to Internxt",
	"link.device": "Device name",
	"link.device-desc": "Shown in the names of conflict copies made on this device.",
	"link.root": "Remote folder",
	"link.root-desc": "Folder of your Internxt Drive that holds this vault.",
	"link.check": "Check",
	"link.checking": "Checking…",
	"link.root-invalid": "Enter a folder path such as /Obsidian/My vault.",
	"link.state.absent": "This folder does not exist yet; it will be created.",
	"link.state.empty": "This folder is empty; it will be used.",
	"link.state.linked":
		"This folder holds a synced vault: this device joins it. Files on both sides are merged, nothing is deleted.",
	"link.state.foreign":
		"This folder contains files but is not an Internxt Drive Sync vault. Its files and this vault's files will be merged, nothing is deleted.",
	"link.state.nested":
		"This folder is inside another synced vault. Two vaults cannot share files: choose a folder outside it.",
	"link.state.contains-vault":
		"This folder contains another synced vault. Two vaults cannot share files: choose a folder that does not contain it.",
	"link.foreign-ack": "I want to merge this folder with this vault",
	"link.check-failed": "Could not check the folder. Check your connection and try again.",
	"link.submit": "Link",
	"link.busy": "Linking…",
	"link.failed": "Linking failed. Check your connection and try again.",

	// Settings tab.
	"settings.account": "Account",
	"settings.email": "Internxt email",
	"settings.session": "Session",
	"settings.session.in": "Logged in.",
	"settings.session.out": "Not logged in.",
	"settings.login": "Log in",
	"settings.logout": "Log out",
	"settings.remember": "Stay logged in on this device",
	"settings.remember-desc":
		"Keeps the session in Obsidian's secret storage on this device only. When off, you log in again each time Obsidian starts.",
	"settings.vault": "Vault",
	"settings.link": "Remote folder",
	"settings.link.none": "Not linked.",
	"settings.link.to": "Linked to {root}.",
	"settings.link.button": "Link",
	"settings.relink": "Link again",
	"settings.unlink": "Unlink",
	"settings.device": "Device name",
	"settings.device-desc": "Shown in the names of conflict copies made on this device.",
	"settings.sync": "Sync",
	"settings.debounce": "Delay after a change",
	"settings.debounce-desc": "Seconds to wait after the last change before syncing (5 to 3600).",
	"settings.proof-delay": "Deletion confirmation delay",
	"settings.proof-delay-desc":
		"Seconds between the two reads that confirm a remote deletion before it is applied here (5 to 600). Internxt servers can briefly return an outdated state, and a file restored from the trash in the meantime is kept.",
	"settings.max-file-size": "Maximum file size",
	"settings.max-file-size-desc":
		"Largest file synced, in MiB (100 to 4096). Files from 100 MiB on are sent and received in pieces when this device supports it. On a phone, files between 20 MB and 100 MiB are never sent from it. Larger files are kept where they are and reported.",
	"settings.merge": "Merge notes edited on two devices",
	"settings.merge-desc":
		"Merges non-overlapping edits of the same note automatically. When off, or when edits overlap, a conflict copy is made next to the note.",
	"settings.sync-now": "Sync now",
	"settings.suspend": "Suspend sync on this device",
	"settings.suspend-desc":
		"While on, nothing syncs from this device, not even Sync now. Kept across restarts. Other devices are not affected.",
	"settings.suspended-anomaly":
		"Paused automatically on an unexpected server answer ({detail}). Turn off to resume after checking for an Internxt Drive Sync update.",
	"settings.guard": "Pause large deletions",
	"settings.guard-desc":
		"Off by default. When on, a sync that would delete more files than these limits within 24 hours waits for your confirmation. One confirmation covers each deleted folder entirely, even when its files arrive over several syncs. Deleted files always go to a trash.",
	"settings.guard.count": "File limit",
	"settings.guard.count-desc":
		"Pause above this many deletions in 24 hours. Leave empty to check only the percentage.",
	"settings.guard.percent": "Percentage limit",
	"settings.guard.percent-desc":
		"Pause above this share of the synced files, in %. Leave empty to check only the file limit. With both, a pause needs both exceeded.",
	"settings.config": "Configuration folder",
	"settings.config-desc":
		"What to sync from {dir}. These choices apply to this device only and are all off by default. Workspace layout and this plugin's settings are never synced.",
	"settings.config.settings": "Settings",
	"settings.config.settings-desc": "Other top-level JSON files: app options, core plugins and their options.",
	"settings.config.appearance": "Appearance",
	"settings.config.appearance-desc": "Appearance options and CSS snippets.",
	"settings.config.hotkeys": "Hotkeys",
	"settings.config.hotkeys-desc": "Custom hotkeys.",
	"settings.config.themes": "Themes",
	"settings.config.themes-desc": "Installed themes.",
	"settings.config.plugins": "Community plugins (code)",
	"settings.config.plugins-desc": "Plugin code and the list of enabled plugins. This syncs executable code.",
	"settings.config.pluginData": "Community plugin settings",
	"settings.config.pluginData-desc": "The settings file of each community plugin.",
	"settings.exclude": "Excluded paths",
	"settings.exclude-desc":
		"One pattern per line, compared without case. * matches within a name, ** any depth, ? one character. A pattern matching a folder excludes its content.",

	// Conflicts view (§5).
	"conflicts.title": "Internxt Drive Sync conflicts",
	"conflicts.empty": "No conflict copies.",
	"conflicts.trash-title": "Move this conflict copy to the trash?",
	"conflicts.trash-body": "{path} goes to the trash. Check that its content is merged into the note first.",

	// Log view.
	"log.title": "Internxt Drive Sync sync log",
	"log.empty": "Nothing logged yet.",
	"log.clear": "Clear",

	// Sync log lines (the view above). Variables are paths, counts, error names and fixed reasons only.
	"synclog.cycle": "cycle: {done} done, {aborted} aborted, {conflicts} conflicts",
	"synclog.busy": "cycle: another window or instance is syncing, retry in 60 s",
	"synclog.error": "error: {name}",
	"synclog.mass-delete-outdated": "mass delete: confirmation of an outdated pause ignored",
	"synclog.too-large": "too large for this device, not synced: {paths}",
	"synclog.too-large-upload": "too large to upload from this device, kept here: {paths}",
	"synclog.forbidden-name": "name not allowed on this device, not synced: {paths}",
	"synclog.folder-move-blocked": "folder move waiting for another move, its content is not synced meanwhile: {paths}",
	"synclog.postponed": "failed the same way several times, postponed (retried later or when it changes): {paths}",
	"synclog.file-folder-collision": "file and folder with the same name on the Drive, both skipped: {paths}",
	"synclog.onto-strangers": "folder moved onto a name another item holds, decided next cycle: {items}",
	"synclog.onto-item": "{folder} (on {key})",
	"synclog.folders-recreated": "empty folders only on the Drive, recreated here: {paths}",
	"synclog.merged": "merged with changes from another device: {paths}",
	"synclog.restored": "previous versions restored: {paths}",
	"synclog.restore-blocked": "previous versions not restored: {paths}",
	"synclog.restore-not-run": "previous versions not restored, the sync did not run: {paths}",
	"synclog.invalid-item": "{operation}: server item {uuid} skipped, invalid {reason}",
	"synclog.no-uuid": "without uuid",
	"synclog.suspended": "sync suspended on this device",
	"synclog.resumed": "sync resumed",
	"synclog.auto-suspended": "sync paused: unexpected server answer ({detail}); resume it once checked",
	"synclog.session-store": "session store: {error}",
	"synclog.login-failed": "login failed: {detail}",
	"synclog.transfer-caps": "transfer caps: {caps}",

	// Report modal (platform probe).
	"report.title": "Internxt Drive Sync report",

	// Previous versions (§2 "Versions précédentes").
	"versions.menu": "Previous versions (Internxt Drive Sync)",
	"versions.title": "Previous versions of {name}",
	"versions.intro":
		"Versions kept in the Internxt archive (.obsidx/archive). Restoring never deletes anything: the current version goes to the archive in turn.",
	"versions.loading": "Loading…",
	"versions.empty": "No archived version of this file.",
	"versions.not-ready": "Internxt Drive Sync: previous versions need a linked vault and an Internxt session.",
	"versions.load-failed": "Internxt Drive Sync: the previous versions could not be read.",
	"versions.reason-e": "replaced",
	"versions.reason-d": "deleted",
	"versions.device-unknown": "device unknown",
	"versions.archived": "archived {date}",
	"versions.probable": "probable: same name, archived by another device",
	"versions.preview": "Preview",
	"versions.preview-failed": "Internxt Drive Sync: the version could not be downloaded.",
	"versions.back": "Back",
	"versions.restore": "Restore",
	"versions.restore-copy": "Restore as a copy",
	"versions.too-large": "Too large to restore on this device.",
	"versions.confirm-title": "Restore this version?",
	"versions.confirm-body":
		"{path} will be replaced by its version of {date}, sent as a new version. The current version goes to the archive: nothing is deleted.",
	"versions.confirm-copy-body": "The version of {date} will be written to {copy}, then synced as a new file.",
	"versions.copy-label": "version of {date}",
	"versions.requested": "Internxt Drive Sync: restoring the version…",
	"notice.restored": "Internxt Drive Sync: previous version restored ({paths}). It is sent at the next sync.",
	"notice.restore-blocked":
		"Internxt Drive Sync: not restored ({paths}). Let the file sync first, or the version is no longer in the archive.",
	"notice.restore-not-run":
		"Internxt Drive Sync: not restored ({paths}): the sync could not run (offline, another window syncing, or sync stopped). Request it again.",
} as const;

export type MessageKey = keyof typeof en;
type Messages = Readonly<Record<MessageKey, string>>;

const fr: Messages = {
	"cmd.sync-now": "Synchroniser maintenant",
	"cmd.login": "Se connecter à Internxt",
	"cmd.link": "Lier ce vault à Internxt",
	"cmd.recreate-marker": "Recréer le marqueur",
	"cmd.review-paused-deletions": "Examiner les suppressions en pause",
	"cmd.open-conflicts": "Ouvrir les conflits",
	"cmd.open-log": "Ouvrir le journal de synchro",
	"cmd.run-platform-probe": "Lancer la sonde de plateforme",
	"cmd.logout": "Se déconnecter d'Internxt",
	"cmd.unlink": "Délier ce vault",
	"cmd.self-test": "Lancer l'autotest Internxt",
	"cmd.versions": "Versions précédentes",
	"cmd.suspend": "Suspendre la synchro",
	"cmd.resume": "Reprendre la synchro",
	"ribbon.sync": "Internxt Drive Sync : synchroniser maintenant",

	"status.signed-out": "Internxt Drive Sync : déconnecté",
	"status.unlinked": "Internxt Drive Sync : non lié",
	"status.starting": "Internxt Drive Sync : en attente de la première synchro",
	"status.idle": "Internxt Drive Sync : à jour",
	"status.syncing": "Internxt Drive Sync : synchro {done}/{total}",
	"status.syncing-start": "Internxt Drive Sync : synchro…",
	"status.paused": "⚠ Internxt Drive Sync : en pause (confirmation requise)",
	"status.stopped": "⚠ Internxt Drive Sync : distant introuvable",
	"status.auth": "⚠ Internxt Drive Sync : se reconnecter",
	"status.offline": "Internxt Drive Sync : hors ligne",
	"status.error": "⚠ Internxt Drive Sync : erreur",
	"status.suspended": "⏸ Internxt Drive Sync : synchro suspendue",
	"status.suspended-anomaly": "⚠ Internxt Drive Sync : en pause (réponse inattendue du serveur)",
	"status.conflicts": "{count} conflits",
	"status.conflict-one": "1 conflit",

	"notice.login-ok": "Internxt Drive Sync : connecté à Internxt.",
	"notice.logged-out": "Internxt Drive Sync : déconnecté. Le vault reste lié.",
	"notice.session-expired":
		"Internxt Drive Sync : votre session Internxt a expiré. Reconnectez-vous pour reprendre la synchro.",
	"notice.email-missing": "Internxt Drive Sync : indiquez d'abord votre e-mail Internxt dans les réglages.",
	"notice.login-first": "Internxt Drive Sync : connectez-vous d'abord à Internxt.",
	"notice.link-first": "Internxt Drive Sync : liez d'abord ce vault à Internxt.",
	"notice.conflicts":
		"Internxt Drive Sync : {count} copies de conflit créées. Ouvrez la vue des conflits pour les examiner.",
	"notice.merged": "Internxt Drive Sync : modifications d'un autre appareil fusionnées dans {path}.",
	"notice.merged-many":
		"Internxt Drive Sync : {count} notes fusionnées avec les modifications d'un autre appareil. Voir le journal de synchro.",
	"notice.folders-recreated":
		"Internxt Drive Sync : {count} dossiers vides présents seulement sur Internxt ont été recréés ici ({paths}). Les dossiers sont désormais synchronisés : en supprimer un ici le supprime sur tous les appareils.",
	"notice.file-folder-collision":
		"Internxt Drive Sync : un fichier et un dossier portent le même nom dans Internxt ({paths}). Un appareil ne peut pas garder les deux : ils sont ignorés, rien n'est supprimé. Renommez l'un des deux dans Internxt pour reprendre leur synchro.",
	"notice.error": "Internxt Drive Sync : la synchro a échoué et sera relancée plus tard. Voir le journal de synchro.",
	"notice.suspended":
		"Internxt Drive Sync : la synchro est suspendue sur cet appareil. Utilisez Reprendre la synchro pour synchroniser à nouveau.",
	"notice.resumed": "Internxt Drive Sync : synchro reprise.",
	"notice.busy": "Internxt Drive Sync : une synchro est déjà en cours.",
	"notice.stopped.root-missing":
		"Internxt Drive Sync : le dossier distant du vault est introuvable dans Internxt. Restaurez-le depuis la corbeille Internxt, ou liez à nouveau ce vault.",
	"notice.stopped.root-emptied":
		"Internxt Drive Sync : le dossier distant du vault est vide dans Internxt. Restaurez ses fichiers depuis la corbeille Internxt, ou liez à nouveau ce vault.",
	"notice.stopped.marker":
		"Internxt Drive Sync : le vault distant est introuvable ou le dossier .obsidx a été supprimé dans Internxt. Restaurez-le depuis la corbeille Internxt, ou utilisez la commande « Recréer le marqueur ».",
	"notice.marker-recreated": "Internxt Drive Sync : marqueur recréé, la synchro reprend.",
	"notice.linked": "Internxt Drive Sync : vault lié à {root}.",
	"notice.unlinked": "Internxt Drive Sync : vault délié. Les fichiers dans Internxt n'ont pas été touchés.",
	"notice.copied": "Copié dans le presse-papiers.",
	"notice.marker-not-linked":
		"Internxt Drive Sync : cet appareil n'a pas d'état de synchro pour ce vault, le marqueur ne peut pas être recréé d'ici. Liez à nouveau ce vault depuis les réglages.",
	"notice.marker-foreign":
		"Internxt Drive Sync : le dossier distant contient le marqueur d'un autre vault. Rien n'a été modifié.",
	"notice.marker-root-missing":
		"Internxt Drive Sync : le dossier distant du vault lui-même a disparu. Restaurez-le depuis la corbeille Internxt, ou liez à nouveau ce vault.",
	"notice.selftest-start": "Internxt Drive Sync : autotest lancé…",
	"notice.selftest-ok": "Internxt Drive Sync : autotest réussi.",
	"notice.selftest-failed": "Internxt Drive Sync : l'autotest a échoué, voir la console développeur.",
	"notice.probe-running": "Internxt Drive Sync : sonde de plateforme en cours…",

	"login.title": "Connexion à Internxt",
	"login.email": "E-mail",
	"login.password": "Mot de passe",
	"login.password-desc": "Utilisé une fois pour la connexion, jamais enregistré.",
	"login.tfa": "Code 2FA",
	"login.tfa-desc": "Seulement si la double authentification est activée.",
	"login.remember": "Rester connecté sur cet appareil",
	"login.remember-desc":
		"Garde la session dans le stockage secret d'Obsidian, sur cet appareil seulement. Elle ne va jamais dans le vault ni dans les réglages du plugin.",
	"login.submit": "Se connecter",
	"login.busy": "Connexion…",
	"login.tfa-required": "Ce compte demande un code 2FA.",
	"login.bad-credentials": "E-mail, mot de passe ou code 2FA incorrect.",
	"login.failed": "La connexion a échoué. Vérifiez votre réseau et réessayez.",

	"button.cancel": "Annuler",
	"button.confirm": "Confirmer",
	"button.close": "Fermer",
	"button.copy": "Copier",
	"button.open": "Ouvrir",
	"button.compare": "Côte à côte",
	"button.trash": "Mettre à la corbeille",
	"button.refresh": "Actualiser",

	"plugins.title": "Synchroniser le code des plugins ?",
	"plugins.body1":
		"Cette option synchronise les plugins communautaires : leur code (main.js), leurs manifestes et la liste des plugins activés. Le code d'un plugin est exécutable et s'exécute avec un accès complet à votre vault et à votre appareil.",
	"plugins.body2":
		"Tout appareil lié à ce vault, ou toute personne pouvant écrire dans votre Drive Internxt, pourrait alors installer ou modifier du code qui s'exécute ici. N'activez cette option que si vous faites confiance à chaque appareil lié à ce vault.",
	"plugins.confirm": "Synchroniser le code des plugins",

	"massdelete.title": "Confirmer les suppressions",
	"massdelete.body":
		"Cette synchro supprimerait plus de fichiers que vos limites de sécurité ne le permettent sur 24 heures. Rien n'a encore été supprimé.",
	"massdelete.unit.folder": "Dossier {path}, avec tout son contenu ({count} fichiers pour l'instant)",
	"massdelete.unit.file": "Fichier : {paths}",
	"massdelete.unit.files": "{count} fichiers : {paths}",
	"massdelete.unit.other-file": "Autre fichier : {paths}",
	"massdelete.unit.other-files": "{count} autres fichiers : {paths}",
	"massdelete.more": "{paths} et {count} de plus",
	"massdelete.scope":
		"Confirmer couvre chaque dossier listé en entier, y compris ses fichiers que les synchros suivantes suppriment dans les 24 heures, et rien en dehors de cette liste.",
	"massdelete.side.local":
		"Sur cet appareil : {planned} fichiers à mettre à la corbeille ({recent} déjà dans les dernières 24 h, seuil {threshold}).",
	"massdelete.side.remote":
		"Dans Internxt : {planned} fichiers à mettre à la corbeille ({recent} déjà dans les dernières 24 h, seuil {threshold}).",
	"massdelete.restore":
		"Les fichiers supprimés se restaurent depuis la corbeille (celle du vault ou du système ici, la corbeille Internxt pour le distant).",
	"massdelete.confirm": "Supprimer ces fichiers",
	"massdelete.later": "Plus tard",

	"attention.paused":
		"⚠ Internxt Drive Sync : des suppressions attendent votre confirmation. Touchez pour les examiner.",
	"attention.auth": "⚠ Internxt Drive Sync : votre session Internxt a expiré. Touchez pour vous reconnecter.",
	"attention.anomaly":
		"⚠ Synchro mise en pause automatiquement : le serveur Internxt a répondu d'une façon que cette version ne comprend pas ({detail}). Rien d'autre n'a été modifié après cette réponse. Vérifiez s'il existe une mise à jour du plugin, puis touchez pour reprendre.",
	"resume.title": "Reprendre la synchro ?",
	"resume.body": "La synchro est suspendue sur cet appareil. Reprendre lance une synchro tout de suite.",
	"resume.body-anomaly":
		"La synchro a été mise en pause automatiquement : le serveur Internxt a répondu d'une façon que cette version ne comprend pas ({detail}). Ne reprenez qu'après avoir vérifié s'il existe une mise à jour d'Internxt Drive Sync ; si la réponse revient, la synchro se remet en pause.",
	"resume.confirm": "Reprendre",

	"marker.title": "Recréer le marqueur ?",
	"marker.body":
		"Cette commande recrée le dossier .obsidx et son marqueur dans le dossier distant du vault, avec le même identifiant de vault : les autres appareils reprennent sans rien changer. À faire seulement si le dossier distant est bien celui de ce vault.",
	"marker.confirm": "Recréer le marqueur",

	"relink.title": "Lier à nouveau ce vault ?",
	"relink.body":
		"La synchro s'arrête et le lien avec le dossier distant est oublié sur cet appareil. Aucun fichier n'est supprimé : la synchro suivante fusionne ce vault avec le dossier distant choisi.",
	"unlink.title": "Délier ce vault ?",
	"unlink.body":
		"La synchro s'arrête sur cet appareil et son état de synchro est effacé. Aucun fichier n'est supprimé, ni ici ni dans Internxt.",
	"unlink.confirm": "Délier",

	"link.title": "Lier ce vault à Internxt",
	"link.device": "Nom de l'appareil",
	"link.device-desc": "Apparaît dans le nom des copies de conflit créées sur cet appareil.",
	"link.root": "Dossier distant",
	"link.root-desc": "Dossier de votre Drive Internxt qui contient ce vault.",
	"link.check": "Vérifier",
	"link.checking": "Vérification…",
	"link.root-invalid": "Indiquez un chemin de dossier, par exemple /Obsidian/Mon vault.",
	"link.state.absent": "Ce dossier n'existe pas encore ; il sera créé.",
	"link.state.empty": "Ce dossier est vide ; il sera utilisé.",
	"link.state.linked":
		"Ce dossier contient un vault synchronisé : cet appareil le rejoint. Les fichiers des deux côtés sont réunis, rien n'est supprimé.",
	"link.state.foreign":
		"Ce dossier contient des fichiers mais n'est pas un vault Internxt Drive Sync. Ses fichiers et ceux de ce vault seront réunis, rien n'est supprimé.",
	"link.state.nested":
		"Ce dossier se trouve dans un autre vault synchronisé. Deux vaults ne peuvent pas partager de fichiers : choisissez un dossier en dehors.",
	"link.state.contains-vault":
		"Ce dossier contient un autre vault synchronisé. Deux vaults ne peuvent pas partager de fichiers : choisissez un dossier qui ne le contient pas.",
	"link.foreign-ack": "Je veux réunir ce dossier avec ce vault",
	"link.check-failed": "Impossible de vérifier le dossier. Vérifiez votre réseau et réessayez.",
	"link.submit": "Lier",
	"link.busy": "Liaison…",
	"link.failed": "La liaison a échoué. Vérifiez votre réseau et réessayez.",

	"settings.account": "Compte",
	"settings.email": "E-mail Internxt",
	"settings.session": "Session",
	"settings.session.in": "Connecté.",
	"settings.session.out": "Non connecté.",
	"settings.login": "Se connecter",
	"settings.logout": "Se déconnecter",
	"settings.remember": "Rester connecté sur cet appareil",
	"settings.remember-desc":
		"Garde la session dans le stockage secret d'Obsidian, sur cet appareil seulement. Désactivé, il faut se reconnecter à chaque démarrage d'Obsidian.",
	"settings.vault": "Vault",
	"settings.link": "Dossier distant",
	"settings.link.none": "Non lié.",
	"settings.link.to": "Lié à {root}.",
	"settings.link.button": "Lier",
	"settings.relink": "Lier à nouveau",
	"settings.unlink": "Délier",
	"settings.device": "Nom de l'appareil",
	"settings.device-desc": "Apparaît dans le nom des copies de conflit créées sur cet appareil.",
	"settings.sync": "Synchro",
	"settings.debounce": "Délai après une modification",
	"settings.debounce-desc": "Secondes d'attente après la dernière modification avant de synchroniser (5 à 3600).",
	"settings.proof-delay": "Délai de confirmation des suppressions",
	"settings.proof-delay-desc":
		"Secondes entre les deux lectures qui confirment une suppression distante avant de l'appliquer ici (5 à 600). Les serveurs d'Internxt peuvent brièvement renvoyer un état périmé, et un fichier restauré de la corbeille entre-temps est conservé.",
	"settings.max-file-size": "Taille maximale des fichiers",
	"settings.max-file-size-desc":
		"Plus gros fichier synchronisé, en Mio (100 à 4096). À partir de 100 Mio, les fichiers sont envoyés et reçus par morceaux si l'appareil le permet. Sur un téléphone, les fichiers entre 20 Mo et 100 Mio ne sont jamais envoyés depuis celui-ci. Les fichiers plus gros restent en place et sont signalés.",
	"settings.merge": "Fusionner les notes modifiées sur deux appareils",
	"settings.merge-desc":
		"Fusionne automatiquement les modifications d'une même note qui ne se chevauchent pas. Désactivé, ou si elles se chevauchent, une copie de conflit est créée à côté de la note.",
	"settings.sync-now": "Synchroniser maintenant",
	"settings.suspend": "Suspendre la synchro sur cet appareil",
	"settings.suspend-desc":
		"Activé, rien ne se synchronise depuis cet appareil, pas même Synchroniser maintenant. Conservé au redémarrage. Les autres appareils ne sont pas concernés.",
	"settings.suspended-anomaly":
		"Mise en pause automatique sur une réponse inattendue du serveur ({detail}). Désactivez pour reprendre après avoir vérifié s'il existe une mise à jour d'Internxt Drive Sync.",
	"settings.guard": "Mettre en pause les suppressions massives",
	"settings.guard-desc":
		"Désactivé par défaut. Activé, une synchro qui supprimerait plus de fichiers que ces limites en 24 heures attend votre confirmation. Une confirmation couvre chaque dossier supprimé en entier, même si ses fichiers arrivent en plusieurs synchros. Les fichiers supprimés vont toujours dans une corbeille.",
	"settings.guard.count": "Limite en fichiers",
	"settings.guard.count-desc":
		"Pause au-delà de ce nombre de suppressions en 24 heures. Vide : seul le pourcentage compte.",
	"settings.guard.percent": "Limite en pourcentage",
	"settings.guard.percent-desc":
		"Pause au-delà de cette part des fichiers synchronisés, en %. Vide : seule la limite en fichiers compte. Avec les deux, il faut dépasser les deux.",
	"settings.config": "Dossier de configuration",
	"settings.config-desc":
		"Ce qui est synchronisé dans {dir}. Ces choix valent pour cet appareil seulement et sont tous désactivés par défaut. La disposition de l'espace de travail et les réglages de ce plugin ne sont jamais synchronisés.",
	"settings.config.settings": "Réglages",
	"settings.config.settings-desc":
		"Autres fichiers JSON du premier niveau : options de l'app, plugins intégrés et leurs options.",
	"settings.config.appearance": "Apparence",
	"settings.config.appearance-desc": "Options d'apparence et extraits CSS.",
	"settings.config.hotkeys": "Raccourcis",
	"settings.config.hotkeys-desc": "Raccourcis clavier personnalisés.",
	"settings.config.themes": "Thèmes",
	"settings.config.themes-desc": "Thèmes installés.",
	"settings.config.plugins": "Plugins communautaires (code)",
	"settings.config.plugins-desc":
		"Code des plugins et liste des plugins activés. Cette option synchronise du code exécutable.",
	"settings.config.pluginData": "Réglages des plugins communautaires",
	"settings.config.pluginData-desc": "Le fichier de réglages de chaque plugin communautaire.",
	"settings.exclude": "Chemins exclus",
	"settings.exclude-desc":
		"Un motif par ligne, comparé sans la casse. * correspond dans un nom, ** à toute profondeur, ? à un caractère. Un motif qui désigne un dossier exclut son contenu.",

	"conflicts.title": "Conflits Internxt Drive Sync",
	"conflicts.empty": "Aucune copie de conflit.",
	"conflicts.trash-title": "Mettre cette copie de conflit à la corbeille ?",
	"conflicts.trash-body": "{path} va à la corbeille. Vérifiez d'abord que son contenu est bien reporté dans la note.",

	"log.title": "Journal de synchro Internxt Drive Sync",
	"log.empty": "Rien dans le journal pour l'instant.",
	"log.clear": "Effacer",

	"synclog.cycle": "cycle : {done} faites, {aborted} interrompues, {conflicts} conflits",
	"synclog.busy": "cycle : une autre fenêtre ou instance synchronise, nouvel essai dans 60 s",
	"synclog.error": "erreur : {name}",
	"synclog.mass-delete-outdated": "suppression massive : confirmation d'une pause périmée ignorée",
	"synclog.too-large": "trop gros pour cet appareil, non synchronisé : {paths}",
	"synclog.too-large-upload": "trop gros pour être envoyé depuis cet appareil, gardé ici : {paths}",
	"synclog.forbidden-name": "nom interdit sur cet appareil, non synchronisé : {paths}",
	"synclog.folder-move-blocked":
		"déplacement de dossier en attente d'un autre déplacement, son contenu n'est pas synchronisé d'ici là : {paths}",
	"synclog.postponed":
		"même échec plusieurs fois, mis en attente (réessayé plus tard ou à sa prochaine modification) : {paths}",
	"synclog.file-folder-collision": "fichier et dossier de même nom sur le Drive, les deux sont ignorés : {paths}",
	"synclog.onto-strangers":
		"dossier déplacé sur un nom qu'occupe un autre élément, décision au prochain cycle : {items}",
	"synclog.onto-item": "{folder} (sur {key})",
	"synclog.folders-recreated": "dossiers vides présents seulement sur le Drive, recréés ici : {paths}",
	"synclog.merged": "fusionné avec les modifications d'un autre appareil : {paths}",
	"synclog.restored": "versions précédentes restaurées : {paths}",
	"synclog.restore-blocked": "versions précédentes non restaurées : {paths}",
	"synclog.restore-not-run": "versions précédentes non restaurées, la synchro n'a pas pu s'exécuter : {paths}",
	"synclog.invalid-item": "{operation} : élément du serveur {uuid} ignoré, {reason} invalide",
	"synclog.no-uuid": "sans uuid",
	"synclog.suspended": "synchro suspendue sur cet appareil",
	"synclog.resumed": "synchro reprise",
	"synclog.auto-suspended":
		"synchro en pause : réponse inattendue du serveur ({detail}) ; à reprendre après vérification",
	"synclog.session-store": "stockage de la session : {error}",
	"synclog.login-failed": "échec de la connexion : {detail}",
	"synclog.transfer-caps": "capacités de transfert : {caps}",

	"report.title": "Rapport Internxt Drive Sync",

	"versions.menu": "Versions précédentes (Internxt Drive Sync)",
	"versions.title": "Versions précédentes de {name}",
	"versions.intro":
		"Versions conservées dans l'archive Internxt (.obsidx/archive). Restaurer ne supprime jamais rien : la version actuelle part à son tour dans l'archive.",
	"versions.loading": "Chargement…",
	"versions.empty": "Aucune version archivée de ce fichier.",
	"versions.not-ready":
		"Internxt Drive Sync : les versions précédentes demandent un vault lié et une session Internxt.",
	"versions.load-failed": "Internxt Drive Sync : impossible de lire les versions précédentes.",
	"versions.reason-e": "remplacée",
	"versions.reason-d": "supprimée",
	"versions.device-unknown": "appareil inconnu",
	"versions.archived": "archivée le {date}",
	"versions.probable": "probable : même nom, archivée par un autre appareil",
	"versions.preview": "Aperçu",
	"versions.preview-failed": "Internxt Drive Sync : impossible de télécharger cette version.",
	"versions.back": "Retour",
	"versions.restore": "Restaurer",
	"versions.restore-copy": "Restaurer comme copie",
	"versions.too-large": "Trop volumineuse pour être restaurée sur cet appareil.",
	"versions.confirm-title": "Restaurer cette version ?",
	"versions.confirm-body":
		"{path} sera remplacé par sa version du {date}, envoyée comme nouvelle version. La version actuelle part dans l'archive : rien n'est supprimé.",
	"versions.confirm-copy-body":
		"La version du {date} sera écrite dans {copy}, puis synchronisée comme un nouveau fichier.",
	"versions.copy-label": "version du {date}",
	"versions.requested": "Internxt Drive Sync : restauration de la version…",
	"notice.restored":
		"Internxt Drive Sync : version précédente restaurée ({paths}). Elle est envoyée à la prochaine synchro.",
	"notice.restore-blocked":
		"Internxt Drive Sync : non restaurée ({paths}). Laissez d'abord le fichier se synchroniser, ou la version n'est plus dans l'archive.",
	"notice.restore-not-run":
		"Internxt Drive Sync : non restaurée ({paths}) : la synchro n'a pas pu s'exécuter (hors ligne, autre fenêtre en cours de synchro, ou synchro arrêtée). Relancez la restauration.",
};

export const LOCALES: Readonly<Record<"en" | "fr", Messages>> = { en, fr };

let current: Messages = en;

/** Picks the UI language from Obsidian's (`getLanguage()`): French for any `fr*` code, English otherwise. */
export function initI18n(language: string): void {
	current = language.toLowerCase().startsWith("fr") ? fr : en;
}

/** Message for `key`, with each `{name}` replaced by `vars[name]` as plain text (never parsed as HTML). */
export function t(key: MessageKey, vars?: Readonly<Record<string, string | number>>): string {
	const text = current[key];
	if (!vars) return text;
	return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
		Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole,
	);
}
