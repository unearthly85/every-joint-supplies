import { afterEach, describe, expect, it } from "vitest"
import { memoryFolder } from "../crypto/vault"
import { makeJoinRequest, newDeviceKeyPair, openSealedChurchKey } from "./devices"
import { JoinDesk } from "./joindesk"
import { newAccessKey } from "./joincode"
import { joinNode } from "./joinclient"
import { startNodeServer } from "./transport"

const churchKey = new Uint8Array(Array.from({ length: 32 }, (_, i) => i))
const now = new Date("2026-12-13T10:00:00.000Z")

async function deskWith(unlocked: boolean): Promise<JoinDesk> {
    const office = await newDeviceKeyPair()
    return new JoinDesk({ office, churchKey: async () => (unlocked ? churchKey : null) })
}

let openServer: { port: number; close(): Promise<void> } | null = null
afterEach(async () => {
    if (openServer !== null) await openServer.close()
    openServer = null
})

describe("join over the sealed transport", () => {
    it("lets a new PC ask to join and collect the sealed church key on 127.0.0.1", async () => {
        const desk = await deskWith(true)
        const accessKey = await newAccessKey()
        const node = await startNodeServer({ folder: memoryFolder(), accessKey, desk })
        openServer = node
        const home = await newDeviceKeyPair()
        const request = await makeJoinRequest("Home laptop", home)
        const client = joinNode({ url: `ws://127.0.0.1:${node.port}`, accessKey })
        expect(await client.ask({ op: "joinHello" })).toMatchObject({ ok: true })
        expect(await client.ask({ op: "joinAsk", request })).toEqual({ ok: true, status: "pending" })
        expect(await desk.approve(desk.listPending()[0].deviceId, now)).toBe("approved")
        const reply = await client.ask({ op: "joinCheck", devicePublicKey: request.devicePublicKey })
        const sealed = (reply as { sealed: Parameters<typeof openSealedChurchKey>[0] }).sealed
        expect(await openSealedChurchKey(sealed, home)).toEqual(churchKey)
    })

    it("does not answer join requests when the node has no desk", async () => {
        const accessKey = await newAccessKey()
        const node = await startNodeServer({ folder: memoryFolder(), accessKey })
        openServer = node
        const reply = await joinNode({ url: `ws://127.0.0.1:${node.port}`, accessKey }).ask({ op: "joinHello" })
        expect(reply).toEqual({ ok: false, error: "That name is not a version file name." })
    })
    it("drops a declined request and refuses a revoked device", async () => {
        const desk = await deskWith(true)
        const a = await makeJoinRequest("Home laptop", await newDeviceKeyPair())
        const b = await makeJoinRequest("Booth PC", await newDeviceKeyPair())
        await desk.handle({ op: "joinAsk", request: a })
        await desk.handle({ op: "joinAsk", request: b })
        desk.decline(desk.listPending()[0].deviceId)
        expect(await desk.handle({ op: "joinCheck", devicePublicKey: a.devicePublicKey })).toEqual({ ok: true, status: "unknown" })
        const idB = desk.listPending()[0].deviceId
        expect(await desk.approve(idB, now)).toBe("approved")
        desk.revoke(idB, now)
        expect(await desk.handle({ op: "joinCheck", devicePublicKey: b.devicePublicKey })).toEqual({ ok: true, status: "revoked" })
        expect(await desk.handle({ op: "joinAsk", request: b })).toEqual({ ok: true, status: "revoked" })
    })
})
