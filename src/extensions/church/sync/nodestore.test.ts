import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { newKey } from "../crypto/envelope"
import { getSodium } from "../crypto/sodium"
import type { KeyProtector } from "../keys/churchKeys"
import { DEFAULT_SYNC_SETTINGS, DEVICE_KEY_FILE, DEVICE_REGISTRY_FILE, loadDeviceRegistry, loadOrCreateDeviceKeyPair, loadSyncSettings, saveDeviceRegistry, saveSyncSettings, SYNC_SETTINGS_FILE } from "./nodestore"

const root = join("node_modules", ".ejs-test", "nodestore")
let counter = 0
async function freshDir(): Promise<string> {
    const dir = join(root, `d${++counter}`)
    await mkdir(dir, { recursive: true })
    return dir
}
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

/** A fake OS protector: reverses the text (not protection, only for tests). */
function fakeProtector(available = true): KeyProtector {
    return {
        available: () => available,
        protect: (text) => new TextEncoder().encode("P:" + [...text].reverse().join("")),
        unprotect: (data) => [...new TextDecoder().decode(data).slice(2)].reverse().join("")
    }
}

describe("sync settings", () => {
    it("saves sealed and loads back; the file never shows the access key in plain", async () => {
        const dir = await freshDir()
        const key = await newKey()
        const s = await getSodium()
        const accessKey = s.to_base64(new Uint8Array(32).fill(9), s.base64_variants.ORIGINAL)
        const settings = { ...DEFAULT_SYNC_SETTINGS, role: "office" as const, deviceName: "Office PC", accessKey }
        await saveSyncSettings(dir, key, settings)
        const raw = await readFile(join(dir, SYNC_SETTINGS_FILE), "utf8")
        expect(raw).not.toContain(accessKey)
        expect(raw).not.toContain("Office PC")
        expect(await loadSyncSettings(dir, key)).toEqual(settings)
    })

    it("returns the defaults when missing, and null for a wrong key or changed file", async () => {
        const dir = await freshDir()
        const key = await newKey()
        expect(await loadSyncSettings(dir, key)).toEqual(DEFAULT_SYNC_SETTINGS)
        await saveSyncSettings(dir, key, { ...DEFAULT_SYNC_SETTINGS, role: "editor" })
        expect(await loadSyncSettings(dir, await newKey())).toBeNull()
        const raw = await readFile(join(dir, SYNC_SETTINGS_FILE), "utf8")
        await writeFile(
            join(dir, SYNC_SETTINGS_FILE),
            raw.replace(/"ct":"(.)/, (_m, c: string) => `"ct":"${c === "A" ? "B" : "A"}`)
        )
        expect(await loadSyncSettings(dir, key)).toBeNull()
    })
})

describe("device key pair", () => {
    it("makes a pair once, keeps it protected on disk, and loads the same pair next time", async () => {
        const dir = await freshDir()
        const protector = fakeProtector()
        const first = await loadOrCreateDeviceKeyPair(dir, protector, {})
        const second = await loadOrCreateDeviceKeyPair(dir, protector, {})
        expect(second.publicKey).toEqual(first.publicKey)
        expect(second.privateKey).toEqual(first.privateKey)
        const s = await getSodium()
        const raw = await readFile(join(dir, DEVICE_KEY_FILE), "utf8")
        expect(raw).not.toContain(s.to_base64(first.privateKey, s.base64_variants.ORIGINAL))
    })

    it("uses the cache within one run, and writes nothing when the protector is unavailable", async () => {
        const dir = await freshDir()
        const cache = {}
        const a = await loadOrCreateDeviceKeyPair(dir, fakeProtector(false), cache)
        const b = await loadOrCreateDeviceKeyPair(dir, fakeProtector(false), cache)
        expect(b).toBe(a)
        await expect(readFile(join(dir, DEVICE_KEY_FILE))).rejects.toThrow()
    })
})

describe("device registry file", () => {
    it("saves and loads the registry, and gives an empty one when missing or malformed", async () => {
        const dir = await freshDir()
        expect(await loadDeviceRegistry(dir)).toEqual({ v: 1, devices: [] })
        const registry = { v: 1 as const, devices: [{ deviceId: "0123456789abcdef", deviceName: "Home laptop", publicKey: "AAAA", approvedAt: "2026-12-13T10:00:00.000Z" }] }
        await saveDeviceRegistry(dir, registry)
        expect(await loadDeviceRegistry(dir)).toEqual(registry)
        await writeFile(join(dir, DEVICE_REGISTRY_FILE), "{nope")
        expect(await loadDeviceRegistry(dir)).toEqual({ v: 1, devices: [] })
    })
})
