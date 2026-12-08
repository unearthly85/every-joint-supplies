import { describe, expect, it } from "vitest"
import { EnvelopeError } from "../crypto/envelope"
import { getSodium } from "../crypto/sodium"
import { approveDevice, deviceId, isDeviceAllowed, makeJoinRequest, newDeviceKeyPair, openSealedChurchKey, revokeDevice, safetyCode, sealChurchKeyForDevice, type DeviceRegistry, type JoinRequest, type SealedChurchKey } from "./devices"

// Made-up fixture data, not a real key: the 32 bytes 0..31 (the same fixture joincode.test.ts uses).
const churchKey = new Uint8Array(Array.from({ length: 32 }, (_, i) => i))

const approvedAt = "2026-12-07T10:00:00.000Z"
const revokedAt = "2026-12-07T11:00:00.000Z"
const reapprovedAt = "2026-12-07T12:00:00.000Z"

/** Test helper: flip the first character of a base64 string (a different valid character). */
function flipFirst(text: string): string {
    return (text.startsWith("A") ? "B" : "A") + text.slice(1)
}

describe("newDeviceKeyPair / deviceId", () => {
    it("makes 32-byte public and private keys that differ between devices", async () => {
        const office = await newDeviceKeyPair()
        const home = await newDeviceKeyPair()
        expect(office.publicKey).toHaveLength(32)
        expect(office.privateKey).toHaveLength(32)
        expect(Buffer.from(office.publicKey).toString("hex")).not.toBe(Buffer.from(home.publicKey).toString("hex"))
        expect(Buffer.from(office.privateKey).toString("hex")).not.toBe(Buffer.from(home.privateKey).toString("hex"))
    })

    it("gives a stable 16-hex-char device id per public key", async () => {
        const office = await newDeviceKeyPair()
        const id = await deviceId(office.publicKey)
        expect(id).toMatch(/^[0-9a-f]{16}$/)
        expect(await deviceId(office.publicKey)).toBe(id)
        const home = await newDeviceKeyPair()
        expect(await deviceId(home.publicKey)).not.toBe(id)
    })
})

describe("makeJoinRequest", () => {
    it("carries the device public key and a fresh 16-byte nonce", async () => {
        const s = await getSodium()
        const home = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", home)
        expect(request.v).toBe(1)
        expect(request.deviceName).toBe("Home laptop")
        expect(s.from_base64(request.devicePublicKey, s.base64_variants.ORIGINAL)).toEqual(home.publicKey)
        expect(s.from_base64(request.nonce, s.base64_variants.ORIGINAL)).toHaveLength(16)
        const again = await makeJoinRequest("Home laptop", home)
        expect(again.nonce).not.toBe(request.nonce)
    })
})

describe("safetyCode", () => {
    it("is the same code on both sides and shows as two groups of 3 digits", async () => {
        const office = await newDeviceKeyPair()
        const home = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", home)
        // The office PC computes the code from the request; the new PC computes it from the office public key.
        const officeCode = await safetyCode(office.publicKey, request)
        const homeCode = await safetyCode(office.publicKey, request)
        expect(officeCode).toMatch(/^\d{3} \d{3}$/)
        expect(homeCode).toBe(officeCode)
    })

    it("sorts the two keys so both sides agree whichever side is the office", async () => {
        const s = await getSodium()
        const keyA = new Uint8Array(32).fill(1)
        const keyB = new Uint8Array(32).fill(2)
        const nonce = s.to_base64(new Uint8Array(16).fill(7), s.base64_variants.ORIGINAL)
        const requestWithB: JoinRequest = { v: 1, deviceName: "Home laptop", devicePublicKey: s.to_base64(keyB, s.base64_variants.ORIGINAL), nonce }
        const requestWithA: JoinRequest = { v: 1, deviceName: "Office PC", devicePublicKey: s.to_base64(keyA, s.base64_variants.ORIGINAL), nonce }
        // The office computes with its own key and the request; the new PC computes with the two keys swapped in — the sorted keys make the codes the same.
        const asOffice = await safetyCode(keyA, requestWithB)
        const asHome = await safetyCode(keyB, requestWithA)
        expect(asOffice).toBe(asHome)
        // Equal keys still produce a code (the sort ends without a difference).
        const sameKey = await safetyCode(keyA, { ...requestWithB, devicePublicKey: s.to_base64(keyA, s.base64_variants.ORIGINAL) })
        expect(sameKey).toMatch(/^\d{3} \d{3}$/)
    })

    it("shows a different code when a request carries an attacker's key (man in the middle)", async () => {
        const office = await newDeviceKeyPair()
        const home = await newDeviceKeyPair()
        const s = await getSodium()
        const homeRequest = await makeJoinRequest("Home laptop", home)
        const homeCode = await safetyCode(office.publicKey, homeRequest)
        // The office sees a request carrying the attacker's public key; the new PC sees its own.
        let attacker = await newDeviceKeyPair()
        let differs = false
        for (let attempt = 0; attempt < 5 && !differs; attempt++) {
            const attackerRequest: JoinRequest = {
                v: 1,
                deviceName: "Sneaky laptop",
                devicePublicKey: s.to_base64(attacker.publicKey, s.base64_variants.ORIGINAL),
                nonce: homeRequest.nonce
            }
            const officeCode = await safetyCode(office.publicKey, attackerRequest)
            if (officeCode !== homeCode) differs = true
            else attacker = await newDeviceKeyPair() // retry generation only if the codes happen to be equal
        }
        expect(differs).toBe(true)
    })

    it("shows a different code for a different nonce", async () => {
        const office = await newDeviceKeyPair()
        const home = await newDeviceKeyPair()
        const first = await makeJoinRequest("Home laptop", home)
        const second = await makeJoinRequest("Home laptop", home)
        expect(await safetyCode(office.publicKey, second)).not.toBe(await safetyCode(office.publicKey, first))
    })

    it("throws a plain error on a bad office key, device key, or nonce", async () => {
        const s = await getSodium()
        const office = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", office)
        await expect(safetyCode(new Uint8Array(31), request)).rejects.toThrow()
        await expect(safetyCode(office.publicKey, { ...request, devicePublicKey: "not base64!" })).rejects.toThrow()
        const shortKey = s.to_base64(new Uint8Array(31), s.base64_variants.ORIGINAL)
        await expect(safetyCode(office.publicKey, { ...request, devicePublicKey: shortKey })).rejects.toThrow()
        await expect(safetyCode(office.publicKey, { ...request, nonce: "not base64!" })).rejects.toThrow()
    })
})

describe("sealChurchKeyForDevice / openSealedChurchKey", () => {
    it("seals the church key for a device and opens it back", async () => {
        const home = await newDeviceKeyPair()
        const sealed = await sealChurchKeyForDevice(churchKey, home.publicKey)
        expect(sealed.v).toBe(1)
        expect(sealed.toDevice).toBe(await deviceId(home.publicKey))
        expect(await openSealedChurchKey(sealed, home)).toEqual(churchKey)
    })

    it("refuses another device's key pair with EnvelopeError", async () => {
        const home = await newDeviceKeyPair()
        const sealed = await sealChurchKeyForDevice(churchKey, home.publicKey)
        const office = await newDeviceKeyPair()
        await expect(openSealedChurchKey(sealed, office)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("refuses a flipped character with EnvelopeError", async () => {
        const home = await newDeviceKeyPair()
        const sealed = await sealChurchKeyForDevice(churchKey, home.publicKey)
        const flipped = { ...sealed, sealed: flipFirst(sealed.sealed) }
        await expect(openSealedChurchKey(flipped, home)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("refuses a wrong version or garbage sealed text with EnvelopeError", async () => {
        const home = await newDeviceKeyPair()
        const sealed = await sealChurchKeyForDevice(churchKey, home.publicKey)
        await expect(openSealedChurchKey({ ...sealed, v: 2 } as unknown as SealedChurchKey, home)).rejects.toBeInstanceOf(EnvelopeError)
        await expect(openSealedChurchKey({ ...sealed, sealed: "not base64!" }, home)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("keeps the church key out of the sealed JSON", async () => {
        const s = await getSodium()
        const home = await newDeviceKeyPair()
        const sealed = await sealChurchKeyForDevice(churchKey, home.publicKey)
        const json = JSON.stringify(sealed)
        expect(json).not.toContain(s.to_hex(churchKey))
        expect(json).not.toContain(s.to_base64(churchKey, s.base64_variants.ORIGINAL))
    })
})

describe("device registry", () => {
    it("approves, revokes, and re-approves a device", async () => {
        const home = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", home)
        const id = await deviceId(home.publicKey)
        let reg: DeviceRegistry = { v: 1, devices: [] }
        reg = await approveDevice(reg, request, new Date(approvedAt))
        expect(reg.devices).toHaveLength(1)
        expect(reg.devices[0]).toEqual({
            deviceId: id,
            deviceName: "Home laptop",
            publicKey: request.devicePublicKey,
            approvedAt
        })
        expect(await isDeviceAllowed(reg, home.publicKey)).toBe(true)

        reg = revokeDevice(reg, id, new Date(revokedAt))
        expect(reg.devices[0].revokedAt).toBe(revokedAt)
        expect(await isDeviceAllowed(reg, home.publicKey)).toBe(false)

        reg = await approveDevice(reg, request, new Date(reapprovedAt))
        expect(reg.devices).toHaveLength(1)
        expect(reg.devices[0].revokedAt).toBeUndefined()
        expect(reg.devices[0].approvedAt).toBe(reapprovedAt)
        expect(await isDeviceAllowed(reg, home.publicKey)).toBe(true)
    })

    it("refuses unknown devices and leaves an unknown revoke alone", async () => {
        const home = await newDeviceKeyPair()
        const stranger = await newDeviceKeyPair()
        const reg = await approveDevice({ v: 1, devices: [] }, await makeJoinRequest("Home laptop", home), new Date(approvedAt))
        expect(await isDeviceAllowed(reg, stranger.publicKey)).toBe(false)
        const unchanged = revokeDevice(reg, "deadbeefdeadbeef", new Date(revokedAt))
        expect(unchanged.devices).toEqual(reg.devices)
        expect(await isDeviceAllowed(unchanged, home.publicKey)).toBe(true)
    })

    it("holds no private key in the registry JSON", async () => {
        const s = await getSodium()
        const home = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", home)
        const reg = await approveDevice({ v: 1, devices: [] }, request, new Date(approvedAt))
        const json = JSON.stringify(reg)
        expect(json).toContain(request.devicePublicKey)
        expect(json).not.toContain(s.to_hex(home.privateKey))
        expect(json).not.toContain(s.to_base64(home.privateKey, s.base64_variants.ORIGINAL))
    })

    it("refuses to approve a request without a valid device key", async () => {
        const home = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", home)
        await expect(approveDevice({ v: 1, devices: [] }, { ...request, devicePublicKey: "not base64!" }, new Date(approvedAt))).rejects.toThrow()
    })
})
