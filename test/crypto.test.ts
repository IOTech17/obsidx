import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
	addToIv,
	aesCtrDecrypt,
	aesCtrEncrypt,
	bucketAuthHeader,
	bytesToHex,
	computeShardHash,
	createCtr,
	decryptText,
	decryptTextWithKey,
	encryptPasswordHash,
	encryptText,
	generateFileBucketKey,
	generateFileKey,
	generateRandomIndex,
	getKeyAndIvFrom,
	hexToBytes,
	isMnemonicValid,
	passToHash,
	shardHasher,
} from "../src/internxt/crypto";

/*
 * Vectors generated with Node 26 by a throwaway script running:
 * crypto-js 4.2.0 (CryptoJS.AES.encrypt passphrase mode), the Internxt CLI
 * crypto.service.ts logic (node:crypto), bip39 3.x, @internxt/inxt-js 3.3.5
 * GenerateFileKey/GenerateFileBucketKey (what the CLI uses), and a node:crypto
 * line-by-line port of rclone-adapter buckets/encrypt.go. All agreed.
 */
const V = {
	cryptojsHex:
		"53616c7465645f5f60d629dc2d6b4a68c563af3dfc45d51f02632f0876afbb868a0520e443e52144809f83efb6597857c07ee7aa71d199491a0f56e5a3f3cf9f",
	cryptojsPlain: "héllo Internxt ✓ 0123456789abcdef",
	evpSalt: "0102030405060708",
	evpKey: "83eabe2d2087767578ff4a0c884301fa4f8fa048c8f0cb472c9cefeba6488383",
	evpIv: "f635264f0b313d7c812c2b57e153de99",
	passPassword: "correct horse battery staple",
	passSalt: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
	passHash: "572d082b9caa5e447a711c553802ffaab01e8aaf40cec21b0a969b396dd3788c",
	sKey: "53616c7465645f5fefb8f05f3926a17fe1bcb63b2c1ed7bbf9382b76950a9d2f03472efda88b91a2f7dcb369e7dfb448cb7f29324fd8de008b2756becbcfa68f",
	mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
	bucketId: "5f1e2d3c4b5a69788796a5b4",
	indexHex: "00112233445566778899aabbccddeeff0123456789abcdeffedcba9876543210",
	bucketKey:
		"b3e5647d90c1785d6ba131e42303af92324df6c6416235134357c37b35ee6c5d637a520a178b231d60f2a008d5a0841347b8c25879c1e75a8de3e00762d12f22",
	fileKey: "f569d23501d8ded5137cb577aec0d30e0364b50de9c62cd1e266253c76d8324e",
	fileIv: "00112233445566778899aabbccddeeff",
	ctrPlain:
		"030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dce3eaf1f8ff060d141b222930373e454c535a61686f767d848b9299a0a7aeb5bcc3cad1d8dfe6edf4fb020910171e252c333a41484f565d646b727980878e959ca3aab1b8",
	ctrCipher:
		"e64b0757e6061fd36efdb039895a3130193474e531a328e1f2e92acaa487ea64e445f4b331f1006215790660ddaba4791c423e43cac18026d3482599931c961c1e5ef09f0e78c30441a3073a6cb77033c466a4e1e89b997ed43810de2ce44aa311f29e34",
	ctrWrapIv: "ffffffffffffffffffffffffffffffff",
	ctrWrapCipher: "6b051ca53acf7ffd47adb88fa9affb5431363c65ef65398bc6b3564c49ed62fae6db49c417075bca1499b46ff97d27fc",
	shardHash: "3cec97e48be0508d0c55fe1915e51197744d1e64",
	emptyShardHash: "b472a266d0bd89c13706a4132ccfb16f7c3b9fcb",
	bridgeUser: "user@example.com",
	userId: "$2a$08$abcdefghijklmnopqrstuv",
	authHeader:
		"Basic dXNlckBleGFtcGxlLmNvbTowODgyZGQyYzc3MmQzNzMyMTFmNTMxY2IyOGExMjIzOTU2NTFlMGUzOWUzYjllMTA5ZTNhYWRlZjVmODc4MjM4",
};

/** Internxt CLI CryptoService.decryptTextWithKey (node:crypto), as an independent decrypter. */
function cliDecrypt(hex: string, secret: string): string {
	const c = Buffer.from(hex, "hex");
	const password = Buffer.concat([Buffer.from(secret, "utf8"), c.subarray(8, 16)]);
	const h: Buffer[] = [];
	let d = password;
	for (let i = 0; i < 3; i++) {
		const digest = createHash("md5").update(d).digest();
		h.push(digest);
		d = Buffer.concat([digest, password]);
	}
	const dec = createDecipheriv("aes-256-cbc", Buffer.concat([h[0]!, h[1]!]), h[2]!);
	return Buffer.concat([dec.update(c.subarray(16)), dec.final()]).toString("utf8");
}

describe("CryptoJS-compatible text encryption", () => {
	it("derives EVP_BytesToKey(MD5) key/iv like CryptoJS", () => {
		const { key, iv } = getKeyAndIvFrom("6KYQBP847D4ATSFA", hexToBytes(V.evpSalt));
		expect(bytesToHex(key)).toBe(V.evpKey);
		expect(bytesToHex(iv)).toBe(V.evpIv);
	});

	it("decrypts a CryptoJS-produced ciphertext", async () => {
		expect(await decryptText(V.cryptojsHex)).toBe(V.cryptojsPlain);
	});

	it("encrypts in a format the CLI (and CryptoJS) can decrypt", async () => {
		const hex = await encryptText(V.cryptojsPlain);
		expect(hex.startsWith("53616c7465645f5f")).toBe(true);
		expect(cliDecrypt(hex, "6KYQBP847D4ATSFA")).toBe(V.cryptojsPlain);
		expect(await decryptText(hex)).toBe(V.cryptojsPlain);
		expect(await encryptText(V.cryptojsPlain)).not.toBe(hex); // random salt
	});

	it("rejects malformed input like Go", async () => {
		await expect(decryptText("zz")).rejects.toThrow();
		await expect(decryptText("53616c7465645f5f")).rejects.toThrow(/too short/);
		await expect(decryptText("00".repeat(32))).rejects.toThrow(/Salted__/);
		await expect(decryptText(V.cryptojsHex.slice(0, -2))).rejects.toThrow(/block size/);
		await expect(decryptTextWithKey(V.cryptojsHex, "wrong secret")).rejects.toThrow();
	});
});

describe("login", () => {
	it("passToHash matches node pbkdf2Sync(sha1, 10000, 32)", async () => {
		expect(await passToHash(V.passPassword, V.passSalt)).toBe(V.passHash);
	});

	it("encryptPasswordHash = encryptText(passToHash(pw, decryptText(sKey)))", async () => {
		const out = await encryptPasswordHash(V.passPassword, V.sKey);
		expect(cliDecrypt(out, "6KYQBP847D4ATSFA")).toBe(V.passHash);
	});
});

describe("file key derivation", () => {
	it("validates mnemonics", () => {
		expect(isMnemonicValid(V.mnemonic)).toBe(true);
		expect(isMnemonicValid(V.mnemonic.replace(/about$/, "abandon"))).toBe(false);
	});

	it("matches inxt-js and the Go port for bucket key, file key and iv", async () => {
		expect(bytesToHex(await generateFileBucketKey(V.mnemonic, V.bucketId))).toBe(V.bucketKey);
		const { key, iv } = await generateFileKey(V.mnemonic, V.bucketId, V.indexHex);
		expect(bytesToHex(key)).toBe(V.fileKey);
		expect(bytesToHex(iv)).toBe(V.fileIv);
	});

	it("rejects an invalid mnemonic like Go", async () => {
		await expect(generateFileBucketKey("not a mnemonic", V.bucketId)).rejects.toThrow(/invalid mnemonic/);
	});

	it("generates 32-byte random indexes", () => {
		const a = generateRandomIndex();
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(generateRandomIndex()).not.toBe(a);
	});
});

describe("AES-256-CTR", () => {
	it("matches node aes-256-ctr (non-block-aligned length)", async () => {
		const key = hexToBytes(V.fileKey);
		const iv = hexToBytes(V.fileIv);
		const enc = await aesCtrEncrypt(key, iv, hexToBytes(V.ctrPlain));
		expect(bytesToHex(enc)).toBe(V.ctrCipher);
		expect(bytesToHex(await aesCtrDecrypt(key, iv, enc))).toBe(V.ctrPlain);
	});

	it("wraps the full 128-bit counter like node/Go", async () => {
		const enc = await aesCtrEncrypt(
			hexToBytes(V.fileKey),
			hexToBytes(V.ctrWrapIv),
			hexToBytes(V.ctrPlain).subarray(0, 48),
		);
		expect(bytesToHex(enc)).toBe(V.ctrWrapCipher);
	});
});

/** Go AddToIV with big.Int, as an independent reference: (iv + n) mod 2^128, big-endian. */
function bigAddToIv(iv: Uint8Array, n: number): string {
	const sum = (BigInt(`0x${bytesToHex(iv)}`) + BigInt(n)) % (1n << 128n);
	return sum.toString(16).padStart(32, "0");
}

/** Byte equality; toEqual walks a multi-MiB array element by element far too slowly. */
function same(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && Buffer.compare(a, b) === 0;
}

/** node aes-256-ctr over the whole buffer (Go cipher.NewCTR), the reference for offset decryption. */
function nodeCtr(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
	const c = createCipheriv("aes-256-ctr", key, iv);
	return new Uint8Array(Buffer.concat([c.update(data), c.final()]));
}

describe("AES-256-CTR at an offset (Go AddToIV / NewCipherAtOffset)", () => {
	it.each([
		["00000000000000000000000000000000", 0],
		["00000000000000000000000000000000", 1],
		["000000000000000000000000000000ff", 1],
		["00112233445566778899aabbccddeeff", 0x10203],
		["0000000000000000ffffffffffffffff", 1],
		["ffffffffffffffffffffffffffffffff", 1],
		["fffffffffffffffffffffffffffffff0", 0x20],
		["fedcba98765432100123456789abcdef", Number.MAX_SAFE_INTEGER],
	])("addToIv(%s, %d) is (iv + n) mod 2^128", (ivHex, n) => {
		const iv = hexToBytes(ivHex);
		expect(bytesToHex(addToIv(iv, n))).toBe(bigAddToIv(iv, n));
		expect(bytesToHex(iv)).toBe(ivHex); // not mutated
	});

	it("addToIv rejects a bad iv or count", () => {
		expect(() => addToIv(new Uint8Array(15), 1)).toThrow(/16 bytes/);
		expect(() => addToIv(new Uint8Array(16), -1)).toThrow(/non-negative/);
		expect(() => addToIv(new Uint8Array(16), 1.5)).toThrow(/non-negative/);
	});

	const key = hexToBytes(V.fileKey);
	const size = 4 * 1024 * 1024 + 64;
	const plain = new Uint8Array(randomBytes(size));

	it.each([V.fileIv, V.ctrWrapIv, "fffffffffffffffffffffffffffffffe"])(
		"apply(k, plain[k..]) equals the whole-stream ciphertext from k (iv %s, incl. 128-bit wrap)",
		async (ivHex) => {
			const iv = hexToBytes(ivHex);
			const whole = nodeCtr(key, iv, plain);
			const ctr = await createCtr(key, iv);
			expect(same(await ctr.apply(0, plain), whole)).toBe(true);
			for (const k of [1, 15, 16, 17, 4 * 1024 * 1024 + 3]) {
				expect(same(await ctr.apply(k, plain.subarray(k)), whole.subarray(k))).toBe(true);
			}
		},
	);

	it("decrypts random (offset, length) slices, aligned or not, like whole-buffer decryption", async () => {
		const iv = hexToBytes(V.ctrWrapIv);
		const cipher = await aesCtrEncrypt(key, iv, plain);
		const ctr = await createCtr(key, iv);
		for (let i = 0; i < 64; i++) {
			const offset = Math.floor(Math.random() * size);
			const length = Math.floor(Math.random() * Math.min(70_000, size - offset + 1));
			const out = await ctr.apply(offset, cipher.subarray(offset, offset + length));
			expect(same(out, plain.subarray(offset, offset + length))).toBe(true);
		}
	});

	it("decrypting a stream chunk by chunk (any chunk size) equals decrypting it whole", async () => {
		const iv = hexToBytes(V.fileIv);
		const cipher = nodeCtr(key, iv, plain);
		const ctr = await createCtr(key, iv);
		for (const chunk of [4 * 1024 * 1024, 1_000_003]) {
			const parts: Uint8Array[] = [];
			for (let o = 0; o < size; o += chunk) parts.push(await ctr.apply(o, cipher.subarray(o, o + chunk)));
			expect(same(Buffer.concat(parts), plain)).toBe(true);
		}
	});

	it("rejects a bad offset", async () => {
		const ctr = await createCtr(key, hexToBytes(V.fileIv));
		await expect(ctr.apply(-1, new Uint8Array(1))).rejects.toThrow(/offset/);
		await expect(ctr.apply(0.5, new Uint8Array(1))).rejects.toThrow(/offset/);
	});
});

describe("integrity and auth", () => {
	it("shardHasher over chunks equals computeShardHash of the concatenation", () => {
		const data = new Uint8Array(randomBytes(100_003));
		for (const chunk of [1, 16, 4096, 100_003]) {
			const h = shardHasher();
			for (let o = 0; o < data.length; o += chunk) h.update(data.subarray(o, o + chunk));
			expect(h.digest()).toBe(computeShardHash(data));
		}
		const h = shardHasher();
		h.update(hexToBytes(V.ctrCipher));
		expect(h.digest()).toBe(V.shardHash);
		expect(shardHasher().digest()).toBe(V.emptyShardHash);
	});

	it("shard hash = ripemd160(sha256(data))", () => {
		expect(computeShardHash(hexToBytes(V.ctrCipher))).toBe(V.shardHash);
		expect(computeShardHash(new Uint8Array())).toBe(V.emptyShardHash);
	});

	it("bucket auth header matches rclone computeBasicAuthHeader", () => {
		expect(bucketAuthHeader(V.bridgeUser, V.userId)).toBe(V.authHeader);
	});
});
