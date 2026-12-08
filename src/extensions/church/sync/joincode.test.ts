import { describe, expect, it } from "vitest"
import { EnvelopeError } from "../crypto/envelope"
import { decodeJoinCode, encodeJoinCode, newAccessKey, openMessage, sealMessage, type JoinInfo } from "./joincode"

// Made-up fixture data, not a real key: the 32 bytes 0..31 as base64 (ORIGINAL variant, no "=" padding).
const fixtureKey = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
const fixtureKeyBytes = Array.from({ length: 32 }, (_, i) => i)

// The fixed vector: the exact join code encodeJoinCode shows for host "192.168.1.20", port 45731, and fixtureKey.
const ipv4Code = "EJS-042C-1A01-2JSA-6001-081G-8186-0W40-J2GB-1G6G-W3RG-2491-650N-2RBH-G68T-3CE1-T7GZ"

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

/** Test helper: build a join code from raw bytes the way the module shows one (Crockford base32, "EJS-" plus groups of 4). */
function codeOf(bytes: number[]): string {
    let chars = ""
    let buffer = 0
    let bits = 0
    for (const byte of bytes) {
        buffer = (buffer << 8) | byte
        bits += 8
        while (bits >= 5) {
            bits -= 5
            chars += CROCKFORD[(buffer >>> bits) & 31]
        }
    }
    if (bits > 0) chars += CROCKFORD[(buffer << (5 - bits)) & 31]
    const groups: string[] = []
    for (let i = 0; i < chars.length; i += 4) groups.push(chars.slice(i, i + 4))
    return "EJS-" + groups.join("-")
}

function info(host: string, port: number, accessKey = fixtureKey): JoinInfo {
    return { v: 1, host, port, accessKey }
}

describe("encodeJoinCode / decodeJoinCode", () => {
    it("round-trips an IPv4 node and shows the fixed vector code", () => {
        const original = info("192.168.1.20", 45731)
        const code = encodeJoinCode(original)
        expect(code).toBe(ipv4Code)
        expect(code).toMatch(/^EJS(-[0-9A-Z]{4})+$/)
        expect(decodeJoinCode(code)).toEqual(original)
    })

    it("round-trips a host name", () => {
        const original = info("office-pc.local", 45731)
        const code = encodeJoinCode(original)
        expect(code).toMatch(/^EJS(-[0-9A-Z]{4})+$/)
        expect(decodeJoinCode(code)).toEqual(original)
    })

    it("round-trips an IPv6 address", () => {
        const original = info("::1", 8080)
        expect(decodeJoinCode(encodeJoinCode(original))).toEqual(original)
    })

    it("decodes the code typed lowercase with spaces and extra dashes", () => {
        const typed = " " + ipv4Code.toLowerCase().split("-").join(" - ") + " "
        expect(decodeJoinCode(typed)).toEqual(info("192.168.1.20", 45731))
    })

    it("decodes the code typed with O for 0 and L for 1", () => {
        const typed = ipv4Code.replace(/0/g, "O").replace(/1/g, "L")
        expect(decodeJoinCode(typed)).toEqual(info("192.168.1.20", 45731))
    })

    it("decodes an info with only v, host, port, and accessKey", () => {
        const decoded = decodeJoinCode(ipv4Code)
        expect(decoded).not.toBeNull()
        expect(Object.keys(decoded!).sort()).toEqual(["accessKey", "host", "port", "v"])
    })

    it("returns null for garbage, a missing marker, truncation, and a wrong version or host kind", () => {
        expect(decodeJoinCode("")).toBeNull()
        expect(decodeJoinCode("not a code")).toBeNull()
        expect(decodeJoinCode("EJS-QUJDRA")).toBeNull() // U is not a Crockford character
        expect(decodeJoinCode(ipv4Code.slice(4))).toBeNull() // no EJS marker
        expect(decodeJoinCode(ipv4Code.slice(0, -5))).toBeNull() // last group cut off: wrong length
        expect(decodeJoinCode(codeOf([2, 4, 192, 168, 1, 20, 178, 163, ...fixtureKeyBytes]))).toBeNull() // version 2
        expect(decodeJoinCode(codeOf([1, 9, 192, 168, 1, 20, 178, 163, ...fixtureKeyBytes]))).toBeNull() // unknown host kind
        expect(decodeJoinCode(codeOf([1, 4, 192]))).toBeNull() // IPv4 with too few bytes
        expect(decodeJoinCode(codeOf([1, 4, 192, 168, 1, 20, 0, 0, ...fixtureKeyBytes]))).toBeNull() // port 0
        expect(decodeJoinCode(codeOf([1, 5, 1, 0xff, 178, 163, ...fixtureKeyBytes]))).toBeNull() // host bytes that are not UTF-8
    })

    it("refuses to encode a wrong version, a bad port, an address too long, or an access key that is not 32 bytes", () => {
        const base = info("192.168.1.20", 45731)
        expect(() => encodeJoinCode({ ...base, v: 2 } as unknown as JoinInfo)).toThrow()
        expect(() => encodeJoinCode({ ...base, port: 0 })).toThrow()
        expect(() => encodeJoinCode({ ...base, port: 70000 })).toThrow()
        expect(() => encodeJoinCode({ ...base, port: 45731.5 })).toThrow()
        expect(() => encodeJoinCode({ ...base, host: "x".repeat(256) })).toThrow()
        expect(() => encodeJoinCode({ ...base, accessKey: "not base64!" })).toThrow()
        expect(() => encodeJoinCode({ ...base, accessKey: fixtureKey.slice(0, -1) })).toThrow() // 31 bytes
    })
})

describe("newAccessKey", () => {
    it("makes 32 fresh random bytes that differ", async () => {
        const a = await newAccessKey()
        const b = await newAccessKey()
        expect(a).toHaveLength(32)
        expect(Buffer.from(a).toString("hex")).not.toBe(Buffer.from(b).toString("hex"))
    })
})

describe("sealMessage / openMessage", () => {
    it("round-trips a sync message under the access key and hides the word list", async () => {
        const key = await newAccessKey()
        const msg = { op: "list" }
        const sealed = await sealMessage(key, msg)
        expect(await openMessage(key, sealed)).toEqual(msg)
        expect(sealed).not.toContain("list")
    })

    it("hides the file names inside a sealed message", async () => {
        const key = await newAccessKey()
        const msg = { op: "get", name: "order-" + "a".repeat(32) + "." + "b".repeat(32) + ".ejs" }
        const sealed = await sealMessage(key, msg)
        expect(sealed).not.toContain("order")
        expect(sealed).not.toContain(".ejs")
        expect(await openMessage(key, sealed)).toEqual(msg)
    })

    it("throws EnvelopeError on a wrong access key", async () => {
        const key = await newAccessKey()
        const sealed = await sealMessage(key, { op: "list" })
        await expect(openMessage(await newAccessKey(), sealed)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("throws EnvelopeError when a character of the sealed text is flipped", async () => {
        const key = await newAccessKey()
        const sealed = await sealMessage(key, { op: "list" })
        const env = JSON.parse(sealed) as { ct: string }
        const flipped = JSON.stringify({ ...env, ct: (env.ct.startsWith("A") ? "B" : "A") + env.ct.slice(1) })
        await expect(openMessage(key, flipped)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("throws EnvelopeError on garbage text", async () => {
        const key = await newAccessKey()
        await expect(openMessage(key, "not an envelope")).rejects.toBeInstanceOf(EnvelopeError)
    })
})
