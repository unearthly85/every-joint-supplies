import { EnvelopeError } from "../crypto/envelope"
import { getSodium, type Sodium } from "../crypto/sodium"

/** Bytes in a device public or private key (X25519). */
const KEY_BYTES = 32
/** Bytes in the join request nonce. */
const NONCE_BYTES = 16
/** The domain string mixed into the safety code hash, so a safety code cannot collide with a hash of other data. */
const SAFETY_DOMAIN = "ejs:safety:v1"
/** A safety code shows 6 decimal digits, so the code is the 64-bit hash value modulo this. */
const SAFETY_MODULUS = 1_000_000

/** A device's own X25519 key pair, 32 bytes each. The private key never leaves the device. */
export interface DeviceKeyPair {
    publicKey: Uint8Array
    privateKey: Uint8Array
}

/**
 * The join request a new PC sends over the join code (n6a): its device public
 * key (base64, sodium ORIGINAL variant, no "=" padding) and a device name,
 * with a fresh 16-byte nonce (base64). The church key is never in the join
 * code or in the request.
 */
export interface JoinRequest {
    v: 1
    deviceName: string
    devicePublicKey: string
    nonce: string
}

/**
 * The church key sealed for one device: an anonymous sealed box
 * (crypto_box_seal) under the device's public key, base64, naming the device
 * by its id. Only the intended device can open it.
 */
export interface SealedChurchKey {
    v: 1
    toDevice: string
    sealed: string
}

/** One device in the office registry: its id, name, public key, and the times it was approved and, if ever, revoked. */
export interface DeviceRecord {
    deviceId: string
    deviceName: string
    publicKey: string
    approvedAt: string
    revokedAt?: string
}

/** The device registry the office PC keeps: only public keys, never a private key or the church key. */
export interface DeviceRegistry {
    v: 1
    devices: DeviceRecord[]
}

/** Make a fresh device key pair (libsodium crypto_box_keypair). */
export async function newDeviceKeyPair(): Promise<DeviceKeyPair> {
    const s = await getSodium()
    const pair = s.crypto_box_keypair()
    return { publicKey: pair.publicKey, privateKey: pair.privateKey }
}

/** The 16-hex-char device id of a public key: BLAKE2b-8-bytes (64 bit) of the key, as hex. */
export async function deviceId(publicKey: Uint8Array): Promise<string> {
    const s = await getSodium()
    return s.to_hex(s.crypto_generichash(8, publicKey, null))
}

/** Build the join request a new PC sends: its device public key and name, with a fresh 16-byte random nonce. */
export async function makeJoinRequest(deviceName: string, me: DeviceKeyPair): Promise<JoinRequest> {
    const s = await getSodium()
    return {
        v: 1,
        deviceName,
        devicePublicKey: s.to_base64(me.publicKey, s.base64_variants.ORIGINAL),
        nonce: s.to_base64(s.randombytes_buf(NONCE_BYTES), s.base64_variants.ORIGINAL)
    }
}

/** Decode a base64 device public key; a plain error (never naming key bytes) when it is not valid base64 of exactly 32 bytes. */
function decodeDeviceKey(s: Sodium, encoded: string): Uint8Array {
    let bytes: Uint8Array
    try {
        bytes = s.from_base64(encoded, s.base64_variants.ORIGINAL)
    } catch {
        throw new Error("That join request does not carry a valid device key.")
    }
    if (bytes.length !== KEY_BYTES) throw new Error("That join request does not carry a valid device key.")
    return bytes
}

/** Sort two 32-byte keys into byte order, so both sides hash them in the same order whichever side is the "office". */
function sortedKeys(a: Uint8Array, b: Uint8Array): [Uint8Array, Uint8Array] {
    for (let i = 0; i < KEY_BYTES; i++) {
        if (a[i] !== b[i]) return a[i] < b[i] ? [a, b] : [b, a]
    }
    return [a, b]
}

/** Join byte arrays into one (plain formatting, not crypto). */
function concatBytes(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
        out.set(part, offset)
        offset += part.length
    }
    return out
}

/**
 * The short safety code both screens show for a join request, so the user
 * approves only when the two codes match (a man in the middle sees different
 * codes): BLAKE2b-8-bytes (64 bit) over the domain string "ejs:safety:v1", the
 * two devices' public keys sorted into byte order, and the request nonce; shown
 * as 6 decimal digits in two groups of 3 ("123 456"). Sorting makes both sides
 * compute the same code whichever side is the "office". A plain error (never
 * naming key bytes) when a key is not valid base64 of exactly 32 bytes or the
 * nonce is not valid base64.
 */
export async function safetyCode(officePublicKey: Uint8Array, request: JoinRequest): Promise<string> {
    const s = await getSodium()
    if (officePublicKey.length !== KEY_BYTES) throw new Error("The office public key is not 32 bytes.")
    const devicePublicKey = decodeDeviceKey(s, request.devicePublicKey)
    let nonce: Uint8Array
    try {
        nonce = s.from_base64(request.nonce, s.base64_variants.ORIGINAL)
    } catch {
        throw new Error("That join request does not carry a valid nonce.")
    }
    const [first, second] = sortedKeys(officePublicKey, devicePublicKey)
    const digest = s.crypto_generichash(8, concatBytes([s.from_string(SAFETY_DOMAIN), first, second, nonce]), null)
    let value = BigInt(0)
    for (const byte of digest) value = (value << BigInt(8)) | BigInt(byte)
    const digits = (value % BigInt(SAFETY_MODULUS)).toString().padStart(6, "0")
    return `${digits.slice(0, 3)} ${digits.slice(3)}`
}

/**
 * Seal the church key for one device: crypto_box_seal (an anonymous sealed box)
 * under the device's public key, with the device id. The result carries only
 * ciphertext — never the church key in plain form — and only the intended
 * device can open it.
 */
export async function sealChurchKeyForDevice(churchKey: Uint8Array, devicePublicKey: Uint8Array): Promise<SealedChurchKey> {
    const s = await getSodium()
    const sealed = s.crypto_box_seal(churchKey, devicePublicKey)
    return {
        v: 1,
        toDevice: await deviceId(devicePublicKey),
        sealed: s.to_base64(sealed, s.base64_variants.ORIGINAL)
    }
}

/**
 * Open a sealed church key with this device's key pair (crypto_box_seal_open).
 * Throws EnvelopeError when the box is not version 1, was sealed for another
 * device, or was tampered with. The error never names the key.
 */
export async function openSealedChurchKey(sealed: SealedChurchKey, me: DeviceKeyPair): Promise<Uint8Array> {
    const s = await getSodium()
    try {
        if (sealed.v !== 1) throw new EnvelopeError()
        const bytes = s.from_base64(sealed.sealed, s.base64_variants.ORIGINAL)
        if (sealed.toDevice !== (await deviceId(me.publicKey))) throw new EnvelopeError()
        return s.crypto_box_seal_open(bytes, me.publicKey, me.privateKey)
    } catch (err) {
        if (err instanceof EnvelopeError) throw err
        throw new EnvelopeError()
    }
}

/**
 * Approve a device, or re-approve it (clearing any revocation): the registry
 * gains or replaces one record with the device id, name, public key, and the
 * approval time. The registry keeps public keys only. A plain error (never
 * naming key bytes) when the request carries no valid device key.
 */
export async function approveDevice(reg: DeviceRegistry, request: JoinRequest, now: Date): Promise<DeviceRegistry> {
    const s = await getSodium()
    const publicKey = decodeDeviceKey(s, request.devicePublicKey)
    const id = await deviceId(publicKey)
    const record: DeviceRecord = {
        deviceId: id,
        deviceName: request.deviceName,
        publicKey: request.devicePublicKey,
        approvedAt: now.toISOString()
    }
    return { v: 1, devices: [...reg.devices.filter((device) => device.deviceId !== id), record] }
}

/** Revoke one device: the record gets a revocation time, so the node refuses that device's sync. An unknown id changes nothing. */
export function revokeDevice(reg: DeviceRegistry, id: string, now: Date): DeviceRegistry {
    return {
        v: 1,
        devices: reg.devices.map((device) => (device.deviceId === id ? { ...device, revokedAt: now.toISOString() } : device))
    }
}

/** True when the device with this public key is approved and not revoked. */
export async function isDeviceAllowed(reg: DeviceRegistry, devicePublicKey: Uint8Array): Promise<boolean> {
    const id = await deviceId(devicePublicKey)
    const record = reg.devices.find((device) => device.deviceId === id)
    return record !== undefined && record.revokedAt === undefined
}
