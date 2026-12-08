import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { envelopeToString, openText, parseEnvelope, sealText } from "../crypto/envelope"
import { getSodium } from "../crypto/sodium"
import type { KeyProtector } from "../keys/churchKeys"
import type { DeviceKeyPair, DeviceRegistry } from "./devices"

const SETTINGS_CTX = "ejs:sync:settings:v1"
export const SYNC_SETTINGS_FILE = "sync-settings.ejs"
export const DEVICE_KEY_FILE = "device-key.bin"

export interface SyncSettings {
    v: 1
    role: "office" | "editor" | "none"
    deviceName: string
    accessKey: string | null
    join: { host: string; port: number } | null
    /** The sealed church key waiting to be opened, when the new PC got it while its church files were locked. */
    pendingSealedKey: string | null
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = { v: 1, role: "none", deviceName: "", accessKey: null, join: null, pendingSealedKey: null }

async function writeAtomic(dir: string, name: string, data: string | Uint8Array): Promise<void> {
    await mkdir(dir, { recursive: true })
    const part = join(dir, name + ".part")
    await writeFile(part, data, { mode: 0o600 })
    await rename(part, join(dir, name))
}

export async function saveSyncSettings(dir: string, churchKey: Uint8Array, settings: SyncSettings): Promise<void> {
    const env = await sealText(churchKey, JSON.stringify(settings), SETTINGS_CTX)
    await writeAtomic(dir, SYNC_SETTINGS_FILE, envelopeToString(env))
}

export async function loadSyncSettings(dir: string, churchKey: Uint8Array): Promise<SyncSettings | null> {
    let text: string
    try {
        text = await readFile(join(dir, SYNC_SETTINGS_FILE), "utf8")
    } catch {
        return { ...DEFAULT_SYNC_SETTINGS }
    }
    try {
        const parsed = JSON.parse(await openText(churchKey, parseEnvelope(text), SETTINGS_CTX)) as Partial<SyncSettings>
        if (parsed.v !== 1) return null
        return { ...DEFAULT_SYNC_SETTINGS, ...parsed, v: 1 }
    } catch {
        return null
    }
}

export async function loadOrCreateDeviceKeyPair(dir: string, protector: KeyProtector, cache: { pair?: DeviceKeyPair }): Promise<DeviceKeyPair> {
    const s = await getSodium()
    if (cache.pair !== undefined) return cache.pair
    if (protector.available()) {
        try {
            const stored = JSON.parse(protector.unprotect(await readFile(join(dir, DEVICE_KEY_FILE)))) as { publicKey: string; privateKey: string }
            const storedPair = { publicKey: s.from_base64(stored.publicKey, s.base64_variants.ORIGINAL), privateKey: s.from_base64(stored.privateKey, s.base64_variants.ORIGINAL) }
            if (storedPair.publicKey.length === 32 && storedPair.privateKey.length === 32) {
                cache.pair = storedPair
                return storedPair
            }
        } catch {
            // missing or unreadable: make a new pair below
        }
    }
    const created = s.crypto_box_keypair()
    const pair = { publicKey: created.publicKey, privateKey: created.privateKey }
    if (protector.available()) {
        const text = JSON.stringify({ publicKey: s.to_base64(pair.publicKey, s.base64_variants.ORIGINAL), privateKey: s.to_base64(pair.privateKey, s.base64_variants.ORIGINAL) })
        await writeAtomic(dir, DEVICE_KEY_FILE, protector.protect(text))
    }
    cache.pair = pair
    return pair
}

export const DEVICE_REGISTRY_FILE = "devices.json"

export async function saveDeviceRegistry(dir: string, registry: DeviceRegistry): Promise<void> {
    await writeAtomic(dir, DEVICE_REGISTRY_FILE, JSON.stringify(registry, null, 2))
}

export async function loadDeviceRegistry(dir: string): Promise<DeviceRegistry> {
    try {
        const parsed = JSON.parse(await readFile(join(dir, DEVICE_REGISTRY_FILE), "utf8")) as DeviceRegistry
        if (parsed.v === 1 && Array.isArray(parsed.devices)) return parsed
    } catch {
        // missing or malformed
    }
    return { v: 1, devices: [] }
}
