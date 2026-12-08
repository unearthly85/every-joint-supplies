import { envelopeToString, openText, parseEnvelope, sealText } from "../crypto/envelope"
import { getSodium } from "../crypto/sodium"

/**
 * Where the node is, plus the random sync access key an editor needs to join:
 * host is an IPv4 address, a host name, or an IPv6 address; port is the node's
 * sync port; accessKey is the base64 (sodium ORIGINAL variant, no "=" padding)
 * of 32 random bytes. A join code never carries the church key.
 */
export interface JoinInfo {
    v: 1
    host: string
    port: number
    accessKey: string
}

/** Current join code version. */
const JOIN_VERSION = 1
/** Bytes in a sync access key. */
const KEY_BYTES = 32
/** Host kind byte: an IPv4 address follows as 4 bytes. */
const HOST_IPV4 = 4
/** Host kind byte: a length byte and UTF-8 host bytes follow (host name or IPv6). */
const HOST_NAMED = 5
/** The fixed marker every join code starts with. */
const PREFIX = "EJS"
/** The envelope context that binds sealed sync messages, so a message sealed under it cannot be replayed as another kind of data. */
const MSG_CTX = "ejs:sync:msg"
/** Crockford base32 alphabet (no I, L, O, U), the same as the recovery code. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
/** The standard base64 alphabet; the ORIGINAL variant drops the "=" padding. */
const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

/** Generate a fresh 32-byte random sync access key (libsodium randombytes_buf). */
export async function newAccessKey(): Promise<Uint8Array> {
    const s = await getSodium()
    return s.randombytes_buf(KEY_BYTES)
}

/** Encode bytes as base64 (standard alphabet, no padding) by plain bit shifting (formatting, not crypto). */
function base64Encode(bytes: Uint8Array): string {
    let out = ""
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i]
        const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
        const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
        out += B64_ALPHABET[b0 >> 2]
        out += B64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)]
        if (i + 1 < bytes.length) out += B64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)]
        if (i + 2 < bytes.length) out += B64_ALPHABET[b2 & 63]
    }
    return out
}

/** Decode base64 (standard alphabet, no padding) to bytes; null when a character is outside the alphabet or the leftover bits are not zero padding. */
function base64Decode(text: string): Uint8Array | null {
    if (text.length % 4 === 1) return null
    const bytes: number[] = []
    let buffer = 0
    let bits = 0
    for (const ch of text) {
        const value = B64_ALPHABET.indexOf(ch)
        if (value === -1) return null
        buffer = (buffer << 6) | value
        bits += 6
        if (bits >= 8) {
            bits -= 8
            bytes.push((buffer >>> bits) & 255)
        }
    }
    if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null
    return new Uint8Array(bytes)
}

/** Encode bytes as Crockford base32 by plain bit shifting (formatting, not crypto). */
function encode32(bytes: Uint8Array): string {
    let out = ""
    let buffer = 0
    let bits = 0
    for (const byte of bytes) {
        buffer = (buffer << 8) | byte
        bits += 8
        while (bits >= 5) {
            bits -= 5
            out += ALPHABET[(buffer >>> bits) & 31]
        }
    }
    if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31]
    return out
}

/** Decode Crockford base32 characters to bytes; null when a character is outside the alphabet or the leftover bits are not zero padding. */
function decode32(text: string): Uint8Array | null {
    const bytes: number[] = []
    let buffer = 0
    let bits = 0
    for (const ch of text) {
        const value = ALPHABET.indexOf(ch)
        if (value === -1) return null
        buffer = (buffer << 5) | value
        bits += 5
        if (bits >= 8) {
            bits -= 8
            bytes.push((buffer >>> bits) & 255)
        }
    }
    if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null
    return new Uint8Array(bytes)
}

/** Show base32 characters as "EJS-" plus groups of 4 joined by "-", the way the app shows a join code. */
function groupCode(chars: string): string {
    const groups: string[] = []
    for (let i = 0; i < chars.length; i += 4) groups.push(chars.slice(i, i + 4))
    return PREFIX + "-" + groups.join("-")
}

/** Parse an IPv4 dotted-quad host into 4 bytes, or null when the host is not an IPv4 address. */
function parseIpv4(host: string): Uint8Array | null {
    const parts = host.split(".")
    if (parts.length !== 4) return null
    const bytes = new Uint8Array(4)
    for (let i = 0; i < 4; i++) {
        const part = parts[i]
        if (!/^\d{1,3}$/.test(part)) return null
        const value = Number(part)
        if (value > 255) return null
        bytes[i] = value
    }
    return bytes
}

/**
 * Encode a JoinInfo as the join code the app shows: a compact binary form
 * (version byte, host as 4 IPv4 bytes or a length byte plus UTF-8 bytes,
 * the port as 2 big-endian bytes, and the 32-byte access key) in Crockford
 * base32, shown as "EJS-" plus groups of 4 joined by "-". Throws a plain
 * error (never naming a key) on an unsupported version, a bad port, an
 * address too long for one length byte, or an access key that is not the
 * base64 of exactly 32 bytes.
 */
export function encodeJoinCode(info: JoinInfo): string {
    if (info.v !== JOIN_VERSION) throw new Error("That join code version is not supported.")
    const key = base64Decode(info.accessKey)
    if (key === null || key.length !== KEY_BYTES) throw new Error("The join code carries no valid access key.")
    if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535) throw new Error("The join code carries no valid port.")
    const bytes: number[] = [JOIN_VERSION]
    const ipv4 = parseIpv4(info.host)
    if (ipv4 !== null) {
        bytes.push(HOST_IPV4)
        for (const byte of ipv4) bytes.push(byte)
    } else {
        const name = new TextEncoder().encode(info.host)
        if (name.length > 255) throw new Error("That address is too long for a join code.")
        bytes.push(HOST_NAMED, name.length)
        for (const byte of name) bytes.push(byte)
    }
    bytes.push(info.port >> 8, info.port & 255)
    for (const byte of key) bytes.push(byte)
    return groupCode(encode32(new Uint8Array(bytes)))
}

/**
 * Decode a typed join code back to its JoinInfo. Forgiving the way it is
 * typed: any case, spaces, dashes, O for 0, and I or L for 1 are accepted.
 * Returns null for garbage, a missing marker, a wrong version, an unknown
 * host kind, a host that is not UTF-8, port 0, or a wrong length. Never
 * throws and never logs.
 */
export function decodeJoinCode(text: string): JoinInfo | null {
    let normalized = ""
    for (let ch of text.toUpperCase()) {
        if (ch === " " || ch === "-") continue
        if (ch === "O") ch = "0"
        else if (ch === "I" || ch === "L") ch = "1"
        normalized += ch
    }
    if (!normalized.startsWith(PREFIX)) return null
    const bytes = decode32(normalized.slice(PREFIX.length))
    if (bytes === null || bytes.length < 2 || bytes[0] !== JOIN_VERSION) return null
    let host: string
    let offset: number
    if (bytes[1] === HOST_IPV4) {
        if (bytes.length < 6) return null
        host = `${bytes[2]}.${bytes[3]}.${bytes[4]}.${bytes[5]}`
        offset = 6
    } else if (bytes[1] === HOST_NAMED) {
        if (bytes.length < 3) return null
        const nameLen = bytes[2]
        if (bytes.length < 3 + nameLen) return null
        try {
            host = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(3, 3 + nameLen))
        } catch {
            return null
        }
        offset = 3 + nameLen
    } else {
        return null
    }
    if (bytes.length < offset + 2) return null
    const port = (bytes[offset] << 8) | bytes[offset + 1]
    if (port < 1) return null
    if (bytes.length !== offset + 2 + KEY_BYTES) return null
    return { v: JOIN_VERSION, host, port, accessKey: base64Encode(bytes.slice(offset + 2)) }
}

/**
 * Seal a sync message (any JSON value) under the access key, as an .ejs
 * envelope string. The context binds the message to sync, and the envelope
 * hides even the file names of the records from anyone on the network.
 */
export async function sealMessage(accessKey: Uint8Array, msg: unknown): Promise<string> {
    const env = await sealText(accessKey, JSON.stringify(msg) ?? "null", MSG_CTX)
    return envelopeToString(env)
}

/**
 * Open a sealed sync message with the access key and parse it back as T.
 * Throws EnvelopeError on a wrong key, a tampered text, or a message sealed
 * under another context. The error never names the key or the plaintext.
 */
export async function openMessage<T>(accessKey: Uint8Array, text: string): Promise<T> {
    const env = parseEnvelope(text)
    return JSON.parse(await openText(accessKey, env, MSG_CTX)) as T
}
