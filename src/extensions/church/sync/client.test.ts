import { afterEach, describe, expect, it, vi } from "vitest"
import { CHURCH_SYNC_CHANNEL, createChurchSyncClient, type ChurchSyncApi } from "./client"

function fakeApi() {
    const sent: { channel: string; data: any }[] = []
    const listeners = new Map<string, (msg: any) => void>()
    const api: ChurchSyncApi = {
        send: (channel, data) => sent.push({ channel, data }),
        receive: (_channel, fn, id) => listeners.set(id ?? "", fn),
        removeListener: (_channel, id) => listeners.delete(id)
    }
    const reply = (msg: any) => [...listeners.values()].forEach((fn) => fn(msg))
    return { api, sent, listeners, reply }
}

describe("createChurchSyncClient", () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it("sends the action and payload with a unique id and resolves the matching ok reply", async () => {
        const { api, sent, listeners, reply } = fakeApi()
        const request = createChurchSyncClient(api)
        const p = request("approve", { deviceId: "0123456789abcdef" })
        expect(sent).toEqual([{ channel: CHURCH_SYNC_CHANNEL, data: { id: "cs-1", action: "approve", deviceId: "0123456789abcdef" } }])
        reply({ id: "cs-9", ok: true, result: "not mine" })
        reply({ id: "cs-1", ok: true, result: { outcome: "approved" } })
        await expect(p).resolves.toEqual({ outcome: "approved" })
        expect(listeners.size).toBe(0)
    })

    it("rejects with the plain error of a not-ok reply, or a default text", async () => {
        const { api, reply } = fakeApi()
        const request = createChurchSyncClient(api)
        const a = request("joinWithCode", { code: "nope" })
        reply({ id: "cs-1", ok: false, error: "That join code could not be read. Check it and try again." })
        await expect(a).rejects.toThrow("That join code could not be read.")
        const b = request("status")
        reply({ id: "cs-2", ok: false })
        await expect(b).rejects.toThrow("Something went wrong with church sync.")
    })

    it("rejects when no reply comes in time and removes its listener", async () => {
        vi.useFakeTimers()
        const { api, listeners } = fakeApi()
        const p = createChurchSyncClient(api, 1000)("status")
        vi.advanceTimersByTime(1001)
        await expect(p).rejects.toThrow("The church sync did not answer. Try again.")
        expect(listeners.size).toBe(0)
    })
})
