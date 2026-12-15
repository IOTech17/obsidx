// `npm version` hook (package.json "version" script): copies the new package.json version into manifest.json
// and, for a stable version, records its minAppVersion in versions.json. npm then commits these files with
// package.json and package-lock.json and tags the commit with the bare version (.npmrc: tag-version-prefix="").
import { readFileSync, writeFileSync } from "node:fs";

const version = process.env.npm_package_version;
if (!version) {
	throw new Error("Run through `npm version <patch|minor|major|x.y.z>`, not directly.");
}

/** @param {string} file */
const readJson = (file) => /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(file, "utf8")));
/** @param {string} file @param {unknown} value */
const writeJson = (file, value) => {
	writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

const manifest = readJson("manifest.json");
manifest.version = version;
writeJson("manifest.json", manifest);

// Pre-releases (1.2.3-beta.1) stay out of versions.json: Obsidian reads it to pick a stable version
// compatible with an older app, and must never fall back to a beta.
if (!version.includes("-")) {
	const versions = readJson("versions.json");
	versions[version] = manifest.minAppVersion;
	writeJson("versions.json", versions);
}
