import { mkdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { newKey } from "../crypto/envelope"
import { getSodium } from "../crypto/sodium"
import { newDeviceKeyPair } from "./devices"
import { loadJoinSettings, loadSettingsForThisComputer, saveJoinSettings, saveSettingsForThisComputer, JOIN_SETTINGS_FILE } from "./joinsettings"
import { DEFAULT_SYNC_SETTINGS, loadSyncSettings, SYNC_SETTINGS_FILE } from "./nodestore"

const root = join("node_modules", ".ejs-test", "joinsettings")
let counter = 0
async function freshDir(): Promise<string> {
    const dir = join(root, `d${++counter}`)
    await mkdir(dir, { recursive: true })
    return dir
}
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

describe("sync settings of a computer that has no church key yet", () => {
    it("saves the join settings sealed with this computer's device key, never in plain form", async () => {
        const dir = await freshDir()
        const device = await newDeviceKeyPair()
        const s = await getSodium()
        const accessKey = s.to_base64(new Uint8Array(32).fill(5), s.base64_variants.ORIGINAL)
        const settings = { ...DEFAULT_SYNC_SETTINGS, role: "editor" as const, accessKey, join: { host: "127.0.0.1", port: 4567 } }
        await saveJoinSettings(dir, device.privateKey, settings)
        const raw = await readFile(join(dir, JOIN_SETTINGS_FILE), "utf8")
        expect(raw).not.toContain(accessKey)
        expect(await loadJoinSettings(dir, device.privateKey)).toEqual(settings)
        expect(await loadJoinSettings(dir, (await newDeviceKeyPair()).privateKey)).toBeNull()
    })

    it("before the church key arrives, reads and writes the join settings", async () => {
        const dir = await freshDir()
        const device = await newDeviceKeyPair()
        expect(await loadSettingsForThisComputer(dir, null, device.privateKey)).toEqual(DEFAULT_SYNC_SETTINGS)
        const settings = { ...DEFAULT_SYNC_SETTINGS, role: "editor" as const, join: { host: "127.0.0.1", port: 4567 } }
        await saveSettingsForThisComputer(dir, null, device.privateKey, settings)
        expect(await loadSettingsForThisComputer(dir, null, device.privateKey)).toEqual(settings)
    })

    it("after the church key arrives, moves the join settings under the church key and removes the join file", async () => {
        const dir = await freshDir()
        const device = await newDeviceKeyPair()
        const churchKey = await newKey()
        const settings = { ...DEFAULT_SYNC_SETTINGS, role: "editor" as const, join: { host: "127.0.0.1", port: 4567 } }
        await saveJoinSettings(dir, device.privateKey, settings)
        expect(await loadSettingsForThisComputer(dir, churchKey, device.privateKey)).toEqual(settings)
        expect(await loadSyncSettings(dir, churchKey)).toEqual(settings)
        await expect(readFile(join(dir, JOIN_SETTINGS_FILE))).rejects.toThrow()
        expect(await readFile(join(dir, SYNC_SETTINGS_FILE), "utf8")).not.toContain("127.0.0.1")
    })
})
