# Publishing Internxt Drive Sync in the Obsidian Community directory

Status as of 2026-12-12. Sources: `obsidianmd/obsidian-developer-docs`, pages *Developer policies*, *Submission
requirements for plugins*, *Submit your plugin* and *Plugin guidelines*, plus the rules shipped in
`eslint-plugin-obsidianmd` (the same checks the automated review applies).

## Checklist

### Done (uncommitted, in the working tree)

- [x] `LICENSE` at the repository root: MIT, `Copyright (c) 2026 iotech17`. It passes the `obsidianmd/validate-license`
  rule.
- [x] `THIRD_PARTY_NOTICES.md`: the MIT notices of internxt/rclone-adapter (source of the client in `src/internxt/`),
  internxt/sdk and internxt/lib (a few endpoints, types and the token-expiry check), and the three runtime
  dependencies bundled in `main.js` (`@noble/hashes`, `@scure/bip39`, `node-diff3`). README "License and credits"
  points to it.
- [x] `README.md` in English (shown on the directory page) and `README.fr.md` in French, linked to each other. The
  "Before you install" section covers every disclosure the policies ask for: paid Internxt plan and account
  required (402 otherwise), network use (only `gateway.internxt.com` and the signed HTTPS transfer URLs it
  returns, and why), no telemetry, no files outside the vault, open source (MIT), unofficial API (with its safety
  net: the automatic pause on an unexpected server answer), not affiliated with Internxt or Obsidian. Platforms are
  stated honestly (iOS never tested on a real device). Both READMEs document **Suspend sync** / **Resume sync**
  (setting and commands, per device, kept across restarts) and the automatic pause (trigger set, where it is
  shown, how to resume).
- [x] `id` `obsidx` is free: not in `community-plugins.json` (11 582 entries checked on 2026-12-12), and it does not
  contain `obsidian`. The display name is free too (see "Display name" below).
- [x] Description: 92 characters, ends with a period, no emoji, no "Obsidian", no "This plugin".
- [x] No `fundingUrl`. `isDesktopOnly: false` is correct: `src/` uses no Node or Electron API (enforced by ESLint and
  by esbuild keeping Node built-ins external).
- [x] Command ids do not contain the plugin id (`sync-now`, `login`, `link`, …). No default hotkeys.
- [x] `npx eslint src --max-warnings 0` passes (with `eslint-plugin-obsidianmd` recommended rules on `src/plugin/`).
- [x] Release format: tags are `x.y.z` without `v`, and every release attaches `main.js`, `manifest.json` and
  `styles.css` (plus `SHA256SUMS`, which Obsidian ignores).

### Done: the display name

`obsidianmd/validate-manifest` reported an **error** on the former name "Obsidx – Internxt Sync" (it starts with
"Ob"):

```text
3:11  error  Plugin name must not include parts of the name "Obsidian" ("obsi", "sidian" or a leading "ob")
```

- [x] `manifest.json` `name` is now **Internxt Drive Sync** (free in `community-plugins.json`). The rule passes on it
  (no problem reported; the former name still gets the error above).
- [x] Every user-visible occurrence follows: the UI strings in `src/plugin/i18n.ts` (status bar, notices, ribbon,
  modal and view titles, "Previous versions (Internxt Drive Sync)", settings, sync log), the console lines of the
  self-test, the README titles and install steps, `THIRD_PARTY_NOTICES.md`, `docs/BETA_TEST.md`, the brand list of
  `obsidianmd/ui/sentence-case` in `eslint.config.mjs`.
- [x] Internal identifiers are unchanged, so installed copies and remote data keep working: id `obsidx`, the folder
  `.obsidian/plugins/obsidx/`, command ids, view types, the remote `.obsidx/` folder, IndexedDB and localStorage
  keys, secret names, class names, CSS classes, package and repository names. The READMEs say the plugin was
  called Obsidx up to 0.1.11.

Optional (a recommendation, not a rule): an action-first description, for example
"Sync your vault with Internxt Drive in both directions, end-to-end encrypted, on desktop and mobile."

### Left for the maintainer

1. ~~Choose the new display name and apply it~~ (done: **Internxt Drive Sync**, see above).
2. Decide whether to rewrite the git history before going public (see the audit below: the current files are
   clean, the history and the commit author email are not).
3. ~~Keep `CLAUDE.md` and `.claude/skills/` out of the public repository~~ (done: both are in `.gitignore`).
4. Commit `LICENSE`, `THIRD_PARTY_NOTICES.md`, `README.md`, `README.fr.md`, `docs/PUBLISHING.md`, `.gitignore`, the
   rename and the cleaned files on `main`. The directory reads `manifest.json` at the HEAD of the default branch.
5. Make the repository public. Checked on 2026-12-12: `IOTech17/obsidx` is **PRIVATE**. Making it public also
   publishes the issues, the Dependabot PRs, the release notes and the Actions logs (checked: release notes and PR
   titles hold nothing private) and enables the dependency review job of `security.yml`.
6. Publish a release whose tag equals the manifest `version` (for example `0.2.0` with the new name).
7. Submit: sign in at [community.obsidian.md](https://community.obsidian.md) with the Obsidian account, link the
   GitHub account (it proves ownership of the repository), add the plugin.
8. Read the automated review. Each fix needs a new release with a higher version. The items below are the ones a
   reviewer may raise; the justification to give is under each.
9. Once listed: update the README install section if needed, announce in the forum *Share & showcase*.

## Items a reviewer may raise, with the answer to give

### Direct `DataAdapter` use (`src/plugin/vault-fs.ts`, `src/plugin/platform-probe.ts`)

The guidelines prefer the Vault API. Answer: "Indexed notes are written through `vault.process`, renamed through
`vault.rename` and trashed through `fileManager.trashFile` (`src/plugin/editor-host.ts`). The adapter is used only
where the Vault API cannot do the job of a sync engine: files Obsidian does not index (the plugin's own `.obsidx/`
working folder, the optional `.obsidian/` configuration sync, temporaries), binaries written byte for byte with
a case-sensitive existence check and exact `stat` mtimes, `appendBinary` to build files of up to several GiB chunk
by chunk without holding them in memory, and `rmdir(path, false)` so a folder is only removed when it is really
empty. The platform probe uses the adapter on purpose, to measure how each platform's adapter behaves (rename over
an existing file, case sensitivity, mtime after `vault.process`). All paths stay inside the vault."

### `window.fetch` on `getResourcePath()` (`src/plugin/vault-fs.ts` `fetchLocal`, `platform-probe.ts` P8)

The plugin bans the global `fetch` in favour of `requestUrl`. Answer: "This is the only `fetch` in `src/`, and it
never reaches the network: it reads a vault file through its local WebView URL (`app://…` on desktop,
`capacitor://…` on mobile), which `requestUrl` cannot load. It reads a byte range (or streams) a large file, so a
file of up to 4 GiB is uploaded in 5 MiB parts without ever being read whole: on a phone, `readBinary` moves the
whole file across the Capacitor bridge as a Base64 string, about 2.7 times its size in the Java heap, and Android
kills Obsidian on large files (measured with a 48 MB body). `cache: "no-store"`
prevents reading stale bytes after a rewrite. Which mode works is probed once per session. All network traffic
goes through `requestUrl`."

### "Run Internxt self-test" command (`self-test`)

A development command that creates and trashes an `obsidx-poc-…` folder at the Drive root. A reviewer may ask to
remove developer tooling. Answer if kept: "Opt-in diagnostic, documented in the README, it only touches a folder it
creates and trashes it at the end." Otherwise hide it behind a developer flag (decision for the maintainer).

### IndexedDB and secret storage

Sync state is in IndexedDB and the session in `app.secretStorage` (or AES-GCM in IndexedDB below 1.11.4). Answer:
"Secrets are never written to `data.json` or the vault so they do not travel with Obsidian Sync, git or backups;
IndexedDB holds the per-device sync state, which must not be synced either."

### Bundled code is minified

`main.js` is minified by esbuild (not obfuscated); the full TypeScript source is in the repository and
`npm run build` reproduces it.

### Third-party notices in `main.js`

The bundled libraries carry no `/*! … */` legal comment, so esbuild keeps no license text in `main.js`; the notices
are in `THIRD_PARTY_NOTICES.md` in the repository. If stricter compliance is wanted, add one line to the esbuild
banner (`esbuild.config.mjs`, outside this task), for example: "Includes code from internxt/rclone-adapter,
@noble/hashes, @scure/bip39 and node-diff3 (MIT); see THIRD_PARTY_NOTICES.md in the repository."

## Pre-public audit (privacy, not secrets)

Scope: `git log -p --all` over every file and commit, commit messages and author metadata, plus release notes,
issues and PR titles on GitHub. gitleaks already passed on the history; this pass looked for personal data that
would become public. This table describes the findings without repeating them.

| # | Finding | Current files | Git history |
| --- | --- | --- | --- |
| 1 | Author and committer email (the maintainer's business address) | not in any file | on every non-Dependabot commit (metadata) |
| 2 | Absolute path of the repository on the developer machine, revealing the local user name | cleaned: `docs/BETA_TEST.md` now says `<repo>` | present (beta guide) |
| 3 | Model of the maintainer's phone, in measurement notes | cleaned: "an Android phone" / "the test phone" in `src/plugin/platform-info.ts`, `test/mocks/obsidian.ts`, `docs/SYNC_DESIGN.md` | present |
| 4 | Name of the maintainer's real vault and of its folders (personal topics), used as test fixtures and in one design entry about a real-use incident | cleaned: neutral fixture names with the same shape (depth, casing, spaces, counts, sort order) in the tests, neutral wording in `docs/SYNC_DESIGN.md` | present (tests and design doc) |
| 5 | Generic test-vault paths and adb commands | kept: not personal (`docs/BETA_TEST.md`) | present |
| 6 | Secret name prefix | code and tests only, with fake ids; no secret value anywhere | same |
| 7 | Internxt plan names | README, as examples of plans; not account data | same |
| 8 | Emails | tests use only `@example.com` | same |

**Status (current files): clean.** A case-insensitive search of the working tree (outside `node_modules/`,
`coverage/`, `.git/`, `package-lock.json` and the gitignored private notes) finds none of the personal items
above. The public GitHub handle in `manifest.json` (`author`), `LICENSE` and the repository URLs is intended.

**Still to decide (the maintainer):** the git history and the commit author email still contain items 1 to 4.
Removing them needs a history rewrite (for example `git filter-repo`, then a force-push, which changes every
commit id and breaks existing clones and tags) or publishing a fresh repository; future commits can use GitHub's
noreply address. Nothing has been rewritten.

Not found anywhere in the history: GitHub tokens, JWTs, the maintainer's vault path on either device, the adb binary
path, the private notes file (never committed), account details. Release notes, PRs (all Dependabot) and issues
(none) hold nothing private.

`CLAUDE.md` and `.claude/skills/` (untracked working notes with private details) are now in `.gitignore`.
