import { describe, expect, it } from "vitest"
import { getSodium } from "../crypto/sodium"
import { deviceId, makeJoinRequest, newDeviceKeyPair, openSealedChurchKey, safetyCode } from "./devices"
import { JoinDesk, isJoinWireRequest } from "./joindesk"

const churchKey = new Uint8Array(Array.from({ length: 32 }, (_, i) => i))
const now = new Date("2026-12-13T10:00:00.000Z")

async function deskWith(unlocked: boolean): Promise<JoinDesk> {
    return new JoinDesk({ office: await newDeviceKeyPair(), churchKey: async () => (unlocked ? churchKey : null) })
}

describe("JoinDesk", () => {
    it("lets both screens compute the same safety code from the office public key", async () => {
        const desk = await deskWith(true)
        const request = await makeJoinRequest("Home laptop", await newDeviceKeyPair())
        const hello = (await desk.handle({ op: "joinHello" })) as { officePublicKey: string }
        await desk.handle({ op: "joinAsk", request })
        const s = await getSodium()
        const onNewPc = await safetyCode(s.from_base64(hello.officePublicKey, s.base64_variants.ORIGINAL), request)
        expect(desk.listPending()).toHaveLength(1)
        expect(desk.listPending()[0].safetyCode).toBe(onNewPc)
    })

    it("hands the church key, sealed to the new PC, after the office approves", async () => {
        const desk = await deskWith(true)
        const home = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", home)
        await desk.handle({ op: "joinAsk", request })
        expect(await desk.handle({ op: "joinCheck", devicePublicKey: request.devicePublicKey })).toEqual({ ok: true, status: "pending" })
        expect(await desk.approve(desk.listPending()[0].deviceId, now)).toBe("approved")
        const reply = (await desk.handle({ op: "joinCheck", devicePublicKey: request.devicePublicKey })) as { status: string; sealed: Parameters<typeof openSealedChurchKey>[0]; keyFile: unknown }
        expect(reply.status).toBe("approved")
        expect(reply.keyFile).toBeNull()
        expect(await openSealedChurchKey(reply.sealed, home)).toEqual(churchKey)
        await expect(openSealedChurchKey(reply.sealed, await newDeviceKeyPair())).rejects.toThrow()
    })

    it("approves nothing while the church files are locked", async () => {
        const desk = await deskWith(false)
        await desk.handle({ op: "joinAsk", request: await makeJoinRequest("Home laptop", await newDeviceKeyPair()) })
        expect(await desk.approve(desk.listPending()[0].deviceId, now)).toBe("locked")
        expect(desk.listPending()).toHaveLength(1)
        expect(await desk.approve("0000000000000000", now)).toBe("unknown")
    })

    it("answers bad-request for malformed requests, and keeps at most 20 pending", async () => {
        const desk = await deskWith(true)
        expect(await desk.handle({ op: "joinAsk", request: { v: 1, deviceName: "x", devicePublicKey: "!!", nonce: "!!" } })).toEqual({ ok: false, error: "bad-request" })
        expect(await desk.handle({ op: "joinCheck", devicePublicKey: "" })).toEqual({ ok: false, error: "bad-request" })
        expect(isJoinWireRequest({ op: "list" })).toBe(false)
        expect(isJoinWireRequest({ op: "joinHello" })).toBe(true)
        for (let i = 0; i < 22; i++) await desk.handle({ op: "joinAsk", request: await makeJoinRequest(`PC ${i}`, await newDeviceKeyPair()) })
        expect(desk.listPending()).toHaveLength(20)
    })
})
