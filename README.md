# Internxt Drive Sync

*[Version française](README.fr.md)*

Internxt Drive Sync syncs an Obsidian vault with [Internxt Drive](https://internxt.com) in both directions, on desktop and on
mobile. File content is end-to-end encrypted by the built-in Internxt client, and the sync engine never destroys
content: a replaced or deleted version always goes to an archive or a trash.

Internxt Drive Sync is an independent project. It is **not affiliated with, endorsed by or supported by Internxt or Obsidian**.

It was called Obsidx up to version 0.1.11; the plugin id stays `obsidx`, so existing installs and their settings carry over.

## Before you install

- **Internxt account and paid plan required.** The plugin logs in through Internxt's CLI/rclone access
  (`/drive/auth/cli/login/access`), which only some plans include (for example Ultimate). On other plans Internxt
  answers **402 Payment Required** and the plugin cannot log in.
- **Unofficial API.** Internxt does not publish this API for third-party apps. The client is ported from Internxt's
  own [rclone-adapter](https://github.com/internxt/rclone-adapter), but Internxt may change the API at any time,
  which could stop the sync until the plugin is updated. The safety net: when the server answers in a way this
  version does not understand (malformed or unexpected answer), sync **pauses itself** on this device at the next
  safe point, before writing anything on top of that answer, and waits for you to resume it (see **Suspend sync**
  below). Nothing is deleted without being archived first, but keep an independent backup of your vault.
- **Network use.** The plugin talks only to Internxt:
  - `https://gateway.internxt.com` (the Internxt API): login and token renewal (`/drive/auth`, `/drive/users`),
    file and folder metadata and the change feed (`/drive/files`, `/drive/folders`, `/drive/storage/trash`), and
    upload/download negotiation (`/network/...`);
  - the signed HTTPS transfer URLs that this API returns, to upload and download the encrypted file content.
    Non-HTTPS transfer URLs are refused.

  These calls are needed to log in, to list what changed on the Drive, and to move your files. There is no other
  service, no analytics and **no telemetry** of any kind, client-side or server-side.
- **Files outside the vault.** None. The plugin reads and writes only inside the vault: your notes, its working
  folder `.obsidx/` at the vault root, its settings in the vault's configuration folder and, only if you enable it,
  the configuration folder you choose to sync. Its sync state lives in the app's IndexedDB and the session in
  Obsidian's secret storage (see [Security and privacy](#security-and-privacy)). Files deleted on another device
  follow Obsidian's "Deleted files" setting (system trash, the vault's `.trash/`, or permanent deletion; the last
  synced version stays on the Drive); files Obsidian does not index go to the system trash, else `.trash/`.
- **Open source.** MIT License, see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Platforms

| Platform | Status |
| --- | --- |
| Linux desktop | Tested on real devices, used daily. |
| Android | Tested on real devices, used daily. |
| Windows, macOS | Expected to work (same desktop app as Linux). Not tested in Obsidian; CI only runs the test suite on these systems. |
| iOS, iPadOS | **Never tested on a real device.** The code avoids what iOS is known to reject, but run the [platform probe](#platform-probe) on a test vault first. |

Minimum Obsidian version: **1.8.7**. Obsidian's secret storage is used from 1.11.4, chunked transfers of large
files from 1.12.3.

## Features

- **Two-way sync** of the vault with a folder of your Internxt Drive (`/Obsidian/<vault name>` by default),
  folders included, even empty ones.
- **Notes edited on two devices** are merged (three-way merge) when the edits do not overlap; otherwise your
  version is kept as a conflict copy next to the note.
- **Nothing is ever destroyed.** Every version replaced or deleted by the sync goes to the remote archive
  `.obsidx/archive/` on the Drive (kept 90 days, then 30 more days in the Internxt trash). The **Previous versions**
  command, or **Previous versions (Internxt Drive Sync)** in a file's menu, lists, previews and restores them.
- **Deletions are confirmed** by two reads spaced by a delay (15 s by default) before being applied, because
  Internxt servers can briefly return a stale state. A rename always wins over a deletion, and content always wins
  over a folder deletion.
- **Large files** up to the **Maximum file size** setting (1 GiB by default, 100 to 4096 MiB) when Obsidian and the
  device allow chunked transfers, otherwise 100 MiB − 1 byte on desktop and 20 MB on mobile. On a phone, files
  between 20 MB and 100 MiB cannot be uploaded (Android runs out of memory above about 20 MB in one piece, and
  Internxt refuses multipart uploads under 100 MiB): such a file is kept on the phone, reported, and never treated
  as deleted.
- **Triggers:** 10 s after startup, when you come back to the app (if the last sync is older than 30 s), when the
  network comes back after being offline, 30 s after the last change (configurable), on demand (command, ribbon
  icon, status bar).
- **Suspend sync** (setting, **Suspend sync** / **Resume sync** commands, per device, kept across restarts):
  nothing syncs from this device, not even **Sync now** or a restore from **Previous versions**, until you resume.
  A cycle already running stops between two operations. Resuming runs one sync. Other devices are not affected.
- **Automatic pause on an unexpected server answer:** the same suspension, set by the plugin when Internxt sends a
  malformed answer or an unexpected HTTP error (for example 400, 403 or 422; never on network errors, timeouts,
  server errors, 401, 404 or 409). It shows the operation and the reason in a persistent notice, the status bar,
  the settings and the sync log. Check for a plugin update, then resume; if the answer comes back, sync pauses
  again. The first sync after resuming reads the whole remote vault again, so nothing skipped meanwhile is missed.
- **Optional configuration sync** (`.obsidian/`), per device and off by default: settings, appearance, hotkeys,
  themes, community plugins (code, behind an explicit confirmation) and plugin settings. Workspace layout and
  Internxt Drive Sync's own settings are never synced.
- **Optional mass-deletion guard** (off by default): pauses a sync that would delete more than a set number or
  share of files within 24 hours and asks for confirmation.
- English and French interface, following Obsidian's language.

## Installation

### From the Community plugins directory

Once the plugin is listed: **Settings → Community plugins → Browse**, search for **Internxt Drive Sync**, install and enable it.

### With BRAT (beta versions)

1. Install and enable **BRAT** (*Obsidian42 – BRAT*) from the Community plugins directory.
2. Run **BRAT: Add a beta plugin for testing**, enter `IOTech17/obsidx`, keep **Latest version** and leave
   **Enable after installing** checked.
3. Optional: in BRAT's settings, turn on **Auto-update plugins at startup**.

### Manually

Download `main.js`, `manifest.json` and `styles.css` from a [release](https://github.com/IOTech17/obsidx/releases),
copy them into `<vault>/.obsidian/plugins/obsidx/`, restart Obsidian and enable **Internxt Drive Sync**.

## Getting started

1. **Log in.** *Settings → Internxt Drive Sync → Log in* (or the **Log in to Internxt** command): email, password, and the 2FA
   code if your account has one. **Stay logged in on this device** (on by default) keeps the session between
   restarts.
2. **Link the vault.** *Settings → Internxt Drive Sync → Link* (or **Link this vault to Internxt**): choose a device name (shown
   in conflict copies) and the remote folder. **Check** tells you what linking will do (create the folder, join a
   vault already synced, or merge with a folder that already holds files, which needs a confirmation). **Link**
   starts the first sync.
3. **Other devices.** Install the plugin, log in, and link the vault **to the same remote folder**. A first sync
   never deletes anything: it merges both sides and makes a conflict copy for each file that differs.

The status bar (on mobile, the ribbon icon's tooltip) shows the state: up to date, syncing n/m, conflicts, offline,
paused, suspended, paused (unexpected server answer), remote vault not found, reconnect. Clicking it offers the
useful action (resume, for a suspended sync). On mobile, a state that needs you (paused deletions, stopped or
automatically paused sync, expired session) also shows a persistent notice and a red badge on the ribbon icon.

## Settings

- **Account:** email, log in/out, **Stay logged in on this device**. Logging out erases the stored session; the
  vault stays linked.
- **Vault:** linked remote folder, **Link again**, **Unlink** (stops the sync and forgets this device's sync state;
  neither the vault nor the Drive is touched), device name.
- **Sync:** delay after a change (5 to 3600 s, 30 s by default), merge of notes edited on two devices, deletion
  confirmation delay (5 to 600 s, 15 s by default), maximum file size, mass-deletion guard, **Sync now**,
  **Suspend sync on this device**.
- **Configuration folder:** six options, all off by default and per device (see Features).
- **Excluded paths:** one pattern per line, case-insensitive (`*` within a name, `**` any depth, `?` one
  character). Excluding a path makes the sync forget it, without deleting anything.

## Conflicts, deletions and the archive

- **Conflict copies** are named `name (conflit <device> <yyyy-mm-dd HHmm>).ext` (the label is always the
  French word "conflit"). The **Open conflicts** command (or the conflict counter in the status bar) lists them,
  with open, side by side, and move to trash.
- **Remote deletions** follow Obsidian's "Deleted files" setting, even for an open note (its tab closes). If that
  setting deletes permanently, the note is removed here without a local trash copy; its last synced version stays
  on the Drive. Files Obsidian does not index go to the system trash, else `.trash/`.
- **Folders** are synced like files. Renaming or moving a folder is sent as one operation; a folder deleted on one
  side while content is added to it elsewhere is kept with that content.
- **File and folder with the same name on the Drive** (Internxt allows it, a device cannot hold both): both are
  skipped and reported, nothing is renamed or deleted. Rename one of them in the Internxt web app.
- **Marker deleted.** If the remote vault folder or its `.obsidx/` folder is trashed, the sync stops with a message.
  Restore it from the Internxt trash, or run **Recreate the marker**.
- **Unreadable server items** (for example very old files without a plain name) are skipped and logged, never
  deleted or treated as deleted.
- **Sync log:** the **Open sync log** command shows the last cycles (operation counts, error names), in memory only,
  with a Copy button.

The detailed rules, including every race between devices, are in [docs/SYNC_DESIGN.md](docs/SYNC_DESIGN.md)
(French).

## Security and privacy

- **The mnemonic is the key to all your files.** It is decrypted with your password at login; anyone who gets it
  can decrypt your whole Drive.
- **Where the session lives.** Your password and 2FA code are never stored. With **Stay logged in**, the token and
  the mnemonic are kept in **Obsidian's secret storage** (`app.secretStorage`, Obsidian 1.11.4 and later) or, on
  older versions, encrypted (AES-GCM) in IndexedDB under a non-extractable key, on this device only. They are
  **never** written to `data.json`, the vault, `.obsidx/`, the log or a notice, so they never travel with Obsidian
  Sync, git or a copy of the vault folder. With the option off, the session stays in memory until Obsidian closes.
- **Threat model.** The token and mnemonic give the same access as your password. This storage does not protect
  against malware running under your account, an unlocked device or a rooted phone.
- **End-to-end encrypted:** file **content** (AES-256-CTR, key derived from the mnemonic). **Visible to Internxt:**
  file and folder **names**, the tree, sizes and dates, as with Internxt's official apps.
- **Integrity.** Internxt's protocol does not authenticate encrypted content: a malicious server that knows a
  file's content could alter it undetected. One more reason to leave plugin-code sync off.
- **Unsafe remote names refused.** A remote name that would leave the vault (`..`, `.`, empty, `/` or `\`), holds
  control or bidirectional characters, or exceeds 255 bytes is never downloaded; it is reported.
- **Token renewal** at half-life and on 401. When it has expired, the status bar shows *reconnect*.

## Platform probe

Before trusting the plugin on a new device (especially a phone, and iOS above all), run **Run platform probe** in a
test vault, preferably after logging in. It prints a copyable report with one `PASS`, `FAIL` or `INCONCLUSIVE` line
per check: server clock, rename and `vault.process` behaviour, case sensitivity, IndexedDB and Web Locks, a
non-extractable WebCrypto key surviving a restart, secret storage writing nothing into the vault, ranged or
streamed local reads, `appendBinary`, ranged downloads and a 20 MB upload. The large-file limits of the device
follow from it. The report contains no token, email, identifier or file content: attach it as is to a bug report.

Probe files are created under `.obsidx/probe/` or named `obsidx-probe-*` and removed at the end. The **Run Internxt
self-test** command is for development: it creates, then trashes, an `obsidx-poc-…` folder at the root of the
Drive (use a test account).

## Development

`src/` uses no Node module (`fs`, `crypto`, `Buffer`…): crypto relies on WebCrypto, `@noble/hashes` and
`@scure/bip39`, and all HTTP goes through Obsidian's `requestUrl` in the plugin (`fetch` in tests and scripts).
The sync engine (`src/sync/`) follows [docs/SYNC_DESIGN.md](docs/SYNC_DESIGN.md); only `src/plugin/` imports
`obsidian`.

```bash
npm install
npm test            # vitest, simulated server and vaults, no network
npm run typecheck
npm run build       # produces main.js
npm run qa          # format, lint (zero warnings), typecheck, tests with coverage, build, knip
npm run qa:full     # qa + npm audit + gitleaks, OSV-Scanner, Semgrep, zizmor
npm run poc         # end-to-end check of the client against a real account (asks for credentials)
npm run probe       # server probes described in docs/SYNC_DESIGN.md §11
```

Releases: `npm version patch|minor|major` updates `package.json`, `manifest.json` and `versions.json` and tags the
version without a `v` prefix; pushing the tag runs `.github/workflows/release.yml`, which checks the versions, runs
`npm run qa` and publishes `main.js`, `manifest.json`, `styles.css` and `SHA256SUMS`.

## License and credits

MIT License, see [LICENSE](LICENSE). The Internxt client in `src/internxt/` is ported from
[internxt/rclone-adapter](https://github.com/internxt/rclone-adapter) (Go, MIT, © 2025 StarHack and Internxt), with
a few parts following [@internxt/sdk](https://github.com/internxt/sdk) and [@internxt/lib](https://github.com/internxt/lib)
(MIT, © 2021 Internxt). Where it differs from the official CLI or SDK, the Go adapter's behaviour is followed and
the difference is noted in the code. Bundled libraries: [@noble/hashes](https://github.com/paulmillr/noble-hashes),
[@scure/bip39](https://github.com/paulmillr/scure-bip39) and [node-diff3](https://github.com/bhousel/node-diff3)
(all MIT). Full notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
