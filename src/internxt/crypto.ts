/**
 * Crypto primitives, ported from rclone-adapter crypto/crypto.go and
 * buckets/encrypt.go. Mobile-safe: WebCrypto (globalThis.crypto.subtle /
 * getRandomValues) plus @noble/hashes for what WebCrypto lacks.
 */

import { md5, ripemd160 } from "@noble/hashes/legacy.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { mnemonicToSeed, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

export { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

/** APP_CRYPTO_SECRET (Go crypto.AppCryptoSecret, CLI .env.template). */
const APP_CRYPTO_SECRET = "6KYQBP847D4ATSFA"; // gitleaks:allow (public Internxt client constant, see .gitleaks.toml)

/** Drive `encryptVersion` for files encrypted with AES-256-CTR. */
export const ENCRYPT_VERSION = "03-aes";

const SALTED_PREFIX = utf8ToBytes("Salted__");

/** WebCrypto typings want ArrayBuffer-backed views; copy only when needed. */
function ab(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : new Uint8Array(bytes);
}

function subtle(): SubtleCrypto {
	return globalThis.crypto.subtle;
}

// ------------------------------------------------ CryptoJS-compatible text

/**
 * OpenSSL EVP_BytesToKey with MD5, 3 rounds (Go getKeyAndIvFrom):
 * d0 = md5(secret || salt), di = md5(d(i-1) || secret || salt);
 * key = d0 || d1 (32 bytes), iv = d2 (16 bytes).
 */
export function getKeyAndIvFrom(secret: string, salt: Uint8Array): { key: Uint8Array; iv: Uint8Array } {
	const password = concatBytes(utf8ToBytes(secret), salt);
	const d0 = md5(password);
	const d1 = md5(concatBytes(d0, password));
	const d2 = md5(concatBytes(d1, password));
	return { key: concatBytes(d0, d1), iv: d2 };
}

async function aesCbc(
	mode: "encrypt" | "decrypt",
	key: Uint8Array,
	iv: Uint8Array,
	data: Uint8Array,
): Promise<Uint8Array> {
	const k = await subtle().importKey("raw", ab(key), "AES-CBC", false, [mode]);
	// WebCrypto AES-CBC applies/strips PKCS#7 padding itself (same as Go pkcs7Pad/pkcs7Unpad).
	const out = await subtle()[mode]({ name: "AES-CBC", iv: ab(iv) }, k, ab(data));
	return new Uint8Array(out);
}

/**
 * AES-256-CBC/PKCS7 encrypt, CryptoJS/OpenSSL format:
 * hex("Salted__" || salt(8 random bytes) || ciphertext).
 */
async function encryptTextWithKey(plainText: string, secret: string): Promise<string> {
	const salt = randomBytes(8);
	const { key, iv } = getKeyAndIvFrom(secret, salt);
	const cipherText = await aesCbc("encrypt", key, iv, utf8ToBytes(plainText));
	return bytesToHex(concatBytes(SALTED_PREFIX, salt, cipherText));
}

/**
 * Inverse of {@link encryptTextWithKey}. Throws if the input is not hex, is
 * shorter than 16 bytes, lacks the "Salted__" prefix, or has bad padding.
 */
export async function decryptTextWithKey(encryptedHex: string, secret: string): Promise<string> {
	const data = hexToBytes(encryptedHex);
	if (data.length < 16) throw new Error("ciphertext too short");
	for (let i = 0; i < SALTED_PREFIX.length; i++) {
		if (data[i] !== SALTED_PREFIX[i]) throw new Error("invalid OpenSSL format: missing Salted__ prefix");
	}
	const content = data.subarray(16);
	if (content.length % 16 !== 0) throw new Error("ciphertext is not a multiple of block size");
	const { key, iv } = getKeyAndIvFrom(secret, data.subarray(8, 16));
	let plain: Uint8Array;
	try {
		plain = await aesCbc("decrypt", key, iv, content);
	} catch {
		throw new Error("failed to decrypt text: invalid padding or key");
	}
	return new TextDecoder().decode(plain);
}

/** {@link encryptTextWithKey} with {@link APP_CRYPTO_SECRET}. */
export async function encryptText(plainText: string): Promise<string> {
	return encryptTextWithKey(plainText, APP_CRYPTO_SECRET);
}

/** {@link decryptTextWithKey} with {@link APP_CRYPTO_SECRET}. */
export async function decryptText(encryptedHex: string): Promise<string> {
	return decryptTextWithKey(encryptedHex, APP_CRYPTO_SECRET);
}

// ------------------------------------------------------------------ login

/** hex(PBKDF2-HMAC-SHA1(password, hexToBytes(saltHex), 10000 iterations, 32 bytes)). */
export async function passToHash(password: string, saltHex: string): Promise<string> {
	const salt = hexToBytes(saltHex);
	const k = await subtle().importKey("raw", ab(utf8ToBytes(password)), "PBKDF2", false, ["deriveBits"]);
	const bits = await subtle().deriveBits(
		{ name: "PBKDF2", hash: "SHA-1", salt: ab(salt), iterations: 10000 },
		k,
		256,
	);
	return bytesToHex(new Uint8Array(bits));
}

/**
 * Login password proof (Go EncryptPasswordHash):
 * encryptText(passToHash(password, decryptText(encryptedSalt))).
 * `encryptedSalt` is PreLoginResponse.sKey.
 */
export async function encryptPasswordHash(password: string, encryptedSalt: string): Promise<string> {
	const salt = await decryptText(encryptedSalt);
	return encryptText(await passToHash(password, salt));
}

/**
 * BIP39 validation against the English wordlist (Go bip39.IsMnemonicValid).
 * @scure/bip39 NFKD-normalises first, Go does not; same result for valid
 * English (ASCII) mnemonics.
 */
export function isMnemonicValid(mnemonic: string): boolean {
	return validateMnemonic(mnemonic, wordlist);
}

// ------------------------------------------------------------ file crypto

/** SHA-512(key || data) (Go GetFileDeterministicKey). */
function getFileDeterministicKey(key: Uint8Array, data: Uint8Array): Uint8Array {
	return sha512(concatBytes(key, data));
}

/**
 * Bucket key = SHA-512(bip39Seed(mnemonic, "") || hexToBytes(bucketId)),
 * 64 bytes (Go GenerateFileBucketKey). Throws on an invalid mnemonic.
 * Go validates the mnemonic and rejects non-hex bucket ids; inxt-js
 * (used by the CLI) does neither. We follow Go.
 */
export async function generateFileBucketKey(mnemonic: string, bucketId: string): Promise<Uint8Array> {
	if (!isMnemonicValid(mnemonic)) throw new Error("invalid mnemonic");
	// PBKDF2-HMAC-SHA512(mnemonic, "mnemonic", 2048, 64). Go does not NFKD-normalise,
	// scure does; no difference for the ASCII English wordlist.
	const seed = await mnemonicToSeed(mnemonic, "");
	return getFileDeterministicKey(seed, hexToBytes(bucketId));
}

/**
 * Per-file key/IV (Go GenerateFileKey):
 * key = SHA-512(bucketKey[0:32] || index)[0:32], iv = index[0:16],
 * where index = hexToBytes(indexHex) (32 bytes).
 */
export async function generateFileKey(
	mnemonic: string,
	bucketId: string,
	indexHex: string,
): Promise<{ key: Uint8Array; iv: Uint8Array }> {
	const bucketKey = await generateFileBucketKey(mnemonic, bucketId);
	const index = hexToBytes(indexHex);
	if (index.length < 16) throw new Error("encryption index too short");
	const key = getFileDeterministicKey(bucketKey.subarray(0, 32), index).subarray(0, 32);
	return { key, iv: index.subarray(0, 16) };
}

/** Random 32-byte encryption index, hex encoded (Go encryptionSetup). */
export function generateRandomIndex(): string {
	return bytesToHex(randomBytes(32));
}

/**
 * AES-256-CTR with a full 128-bit big-endian counter starting at `iv`
 * (Node createCipheriv('aes-256-ctr'), Go cipher.NewCTR). No padding.
 * WebCrypto: { name: "AES-CTR", counter: iv, length: 128 }.
 */
export async function aesCtrEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
	const k = await subtle().importKey("raw", ab(key), "AES-CTR", false, ["encrypt"]);
	const out = await subtle().encrypt({ name: "AES-CTR", counter: ab(iv), length: 128 }, k, ab(data));
	return new Uint8Array(out);
}

/** Same operation as {@link aesCtrEncrypt} (CTR is symmetric). */
export async function aesCtrDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
	return aesCtrEncrypt(key, iv, data);
}

const AES_BLOCK = 16;

/**
 * iv + n as a 128-bit big-endian integer, mod 2^128 (Go AddToIV; wraps like
 * cipher.NewCTR). `n` is a block count, a non-negative safe integer.
 */
export function addToIv(iv: Uint8Array, n: number): Uint8Array {
	if (iv.length !== AES_BLOCK) throw new Error("addToIv: iv must be 16 bytes");
	if (!Number.isSafeInteger(n) || n < 0) throw new Error("addToIv: n must be a non-negative safe integer");
	const out = new Uint8Array(iv);
	let carry = n;
	for (let i = AES_BLOCK - 1; i >= 0 && carry > 0; i--) {
		const sum = (out[i] ?? 0) + (carry % 256);
		out[i] = sum % 256;
		carry = Math.floor(carry / 256) + (sum >= 256 ? 1 : 0);
	}
	return out;
}

/** AES-256-CTR keystream positioned at any byte offset (Go NewCipherAtOffset). */
interface CtrAtOffset {
	/** Encrypts (= decrypts) `data` as if it sat at byte `offset` of the stream started at the base iv. */
	apply(offset: number, data: Uint8Array): Promise<Uint8Array>;
}

/**
 * {@link CtrAtOffset} for `key`/`iv`; the key is imported once. apply(offset):
 * counter = iv + floor(offset / 16), and an unaligned offset encrypts
 * offset % 16 leading zero bytes that are dropped from the result.
 */
export async function createCtr(key: Uint8Array, iv: Uint8Array): Promise<CtrAtOffset> {
	const k = await subtle().importKey("raw", ab(key), "AES-CTR", false, ["encrypt"]);
	return {
		async apply(offset: number, data: Uint8Array): Promise<Uint8Array> {
			if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("ctr: invalid offset");
			const skip = offset % AES_BLOCK;
			const counter = ab(addToIv(iv, Math.floor(offset / AES_BLOCK)));
			let input = data;
			if (skip > 0) {
				input = new Uint8Array(skip + data.length);
				input.set(data, skip);
			}
			const out = await subtle().encrypt({ name: "AES-CTR", counter, length: 128 }, k, ab(input));
			return new Uint8Array(out, skip);
		},
	};
}

/** Incremental {@link computeShardHash}: feed the ciphertext in order, then digest once. */
export function shardHasher(): { update(enc: Uint8Array): void; digest(): string } {
	const h = sha256.create();
	return {
		update(enc: Uint8Array): void {
			h.update(enc);
		},
		digest(): string {
			return bytesToHex(ripemd160(h.digest()));
		},
	};
}

/**
 * Shard hash sent to /files/finish and checked on download:
 * hex(RIPEMD-160(SHA-256(encryptedBytes))) (Go ComputeFileHash).
 */
export function computeShardHash(encrypted: Uint8Array): string {
	return bytesToHex(ripemd160(sha256(encrypted)));
}

/**
 * Bucket (network) Authorization header (rclone backend
 * computeBasicAuthHeader): "Basic " + base64(bridgeUser + ":" + hex(SHA-256(userId))).
 */
export function bucketAuthHeader(bridgeUser: string, userId: string): string {
	const creds = utf8ToBytes(`${bridgeUser}:${bytesToHex(sha256(utf8ToBytes(userId)))}`);
	let bin = "";
	for (const b of creds) bin += String.fromCharCode(b);
	return "Basic " + btoa(bin);
}
