import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { envelopeToString, openText, parseEnvelope, sealText } from "../crypto/envelope"
import { getSodium } from "../crypto/sodium"
import { DEFAULT_SYNC_SETTINGS, loadSyncSettings, saveSyncSettings, type SyncSettings } from "./nodestore"

const JOIN_CTX = "ejs:sync:join:v1"
export const JOIN_SETTINGS_FILE = "sync-join.ejs"

/** A separate key for this file, derived from the device private key with keyed BLAKE2b, so the X25519 key itself is never used as a cipher key. */
async function joinKey(devicePrivateKey: Uint8Array): Promise<Uint8Array> {
    const s = await getSodium()
    return s.crypto_generichash(32, s.from_string(JOIN_CTX), devicePrivateKey)
}

async function writeAtomic(dir: string, name: string, data: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    const part = join(dir, name + ".part")
    await writeFile(part, data, { mode: 0o600 })
    await rename(part, join(dir, name))
}

export async function saveJoinSettings(dir: string, devicePrivateKey: Uint8Array, settings: SyncSettings): Promise<void> {
    const env = await sealText(await joinKey(devicePrivateKey), JSON.stringify(settings), JOIN_CTX)
    await writeAtomic(dir, JOIN_SETTINGS_FILE, envelopeToString(env))
}

export async function loadJoinSettings(dir: string, devicePrivateKey: Uint8Array): Promise<SyncSettings | null> {
    let text: string
    try {
        text = await readFile(join(dir, JOIN_SETTINGS_FILE), "utf8")
    } catch {
        return { ...DEFAULT_SYNC_SETTINGS }
    }
    try {
        const parsed = JSON.parse(await openText(await joinKey(devicePrivateKey), parseEnvelope(text), JOIN_CTX)) as Partial<SyncSettings>
        if (parsed.v !== 1) return null
        return { ...DEFAULT_SYNC_SETTINGS, ...parsed, v: 1 }
    } catch {
        return null
    }
}

export async function loadSettingsForThisComputer(dir: string, churchKey: Uint8Array | null, devicePrivateKey: Uint8Array): Promise<SyncSettings | null> {
    if (churchKey !== null) {
        const own = await loadSyncSettings(dir, churchKey)
        if (own !== null && JSON.stringify(own) !== JSON.stringify(DEFAULT_SYNC_SETTINGS)) return own
        const joined = await loadJoinSettings(dir, devicePrivateKey)
        if (joined === null) return own
        if (JSON.stringify(joined) !== JSON.stringify(DEFAULT_SYNC_SETTINGS)) {
            await saveSyncSettings(dir, churchKey, joined)
            await rm(join(dir, JOIN_SETTINGS_FILE), { force: true })
        }
        return joined
    }
    return loadJoinSettings(dir, devicePrivateKey)
}

export async function saveSettingsForThisComputer(dir: string, churchKey: Uint8Array | null, devicePrivateKey: Uint8Array, settings: SyncSettings): Promise<void> {
    if (churchKey !== null) await saveSyncSettings(dir, churchKey, settings)
    else await saveJoinSettings(dir, devicePrivateKey, settings)
}
