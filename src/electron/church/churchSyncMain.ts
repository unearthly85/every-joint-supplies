import type { IpcMainEvent } from "electron"
import { join } from "node:path"
import { diskFolder, loadChurchKeyFile } from "../../extensions/church/crypto/disk"
import { getSodium } from "../../extensions/church/crypto/sodium"
import { deviceId, type DeviceKeyPair } from "../../extensions/church/sync/devices"
import { advertiseNode, joinInfoForLan, lanAddresses, LAN_LISTEN_HOST } from "../../extensions/church/sync/discovery"
import { encodeJoinCode, newAccessKey } from "../../extensions/church/sync/joincode"
import { JoinDesk } from "../../extensions/church/sync/joindesk"
import { loadDeviceRegistry, loadOrCreateDeviceKeyPair, loadSyncSettings, saveDeviceRegistry, saveSyncSettings, type SyncSettings } from "../../extensions/church/sync/nodestore"
import { startNodeServer } from "../../extensions/church/sync/transport"
import { appDataPath } from "../data/store"
import { getDataFolderRoot } from "../utils/files"
import { getChurchKeys, protector } from "./churchKeyMain"

export const CHURCH_SYNC_CHANNEL = "EJS_CHURCH_SYNC"
const GENERIC_ERROR = "Something went wrong with church sync."

const listenHost = process.env.EJS_SYNC_HOST === "127.0.0.1" ? "127.0.0.1" : LAN_LISTEN_HOST

const churchDir = join(appDataPath, "church")
const replica = diskFolder(join(getDataFolderRoot(), "Church copy", "sync"))

const deviceCache: { pair?: DeviceKeyPair } = {}
let desk: JoinDesk | null = null
let node: { port: number; close(): Promise<void> } | null = null
let advert: { stop(): Promise<void> } | null = null
let settings: SyncSettings | null = null

async function churchKeyOrNull(): Promise<Uint8Array | null> {
    try {
        return await getChurchKeys().withChurchKey((key) => Promise.resolve(key))
    } catch {
        return null
    }
}

// Access keys use base64 without "=" padding, the same form as in a join code.
async function keyText(bytes: Uint8Array): Promise<string> {
    const s = await getSodium()
    return s.to_base64(bytes, s.base64_variants.ORIGINAL_NO_PADDING)
}

async function keyBytes(text: string): Promise<Uint8Array> {
    const s = await getSodium()
    return s.from_base64(text, s.base64_variants.ORIGINAL_NO_PADDING)
}

function device(): Promise<DeviceKeyPair> {
    return loadOrCreateDeviceKeyPair(churchDir, protector, deviceCache)
}

async function loadSettings(): Promise<SyncSettings> {
    const key = await churchKeyOrNull()
    if (key === null) throw new Error("Unlock the church files first.")
    if (settings === null) {
        const loaded = await loadSyncSettings(churchDir, key)
        if (loaded === null) throw new Error("The saved sync settings could not be read.")
        settings = loaded
    }
    return settings
}

async function saveSettings(): Promise<void> {
    const key = await churchKeyOrNull()
    if (key !== null && settings !== null) await saveSyncSettings(churchDir, key, settings)
}

async function getDesk(): Promise<JoinDesk> {
    if (desk === null) desk = new JoinDesk({ office: await device(), churchKey: churchKeyOrNull, registry: await loadDeviceRegistry(churchDir), keyFile: () => loadChurchKeyFile(churchDir) })
    return desk
}

export async function stopChurchSync(): Promise<void> {
    if (advert !== null) await advert.stop().catch(() => undefined)
    advert = null
    if (node !== null) await node.close().catch(() => undefined)
    node = null
}

async function startOffice(): Promise<{ joinCode: string | null; port: number }> {
    const current = await loadSettings()
    if (current.accessKey === null) current.accessKey = await keyText(await newAccessKey())
    current.role = "office"
    await saveSettings()
    if (node === null) node = await startNodeServer({ folder: replica, accessKey: await keyBytes(current.accessKey), host: listenHost, desk: await getDesk() })
    if (advert === null) advert = advertiseNode({ name: current.deviceName || "Church office computer", port: node.port, officeDeviceId: await deviceId((await device()).publicKey) })
    const info = joinInfoForLan(node.port, current.accessKey, listenHost === "127.0.0.1" ? { lo: [{ address: "127.0.0.1", family: "IPv4", internal: false }] } : undefined)
    return { joinCode: info === null ? null : encodeJoinCode(info), port: node.port }
}

async function status(): Promise<unknown> {
    const key = await churchKeyOrNull()
    const me = await device()
    let role: SyncSettings["role"] = "none"
    if (key !== null) {
        try {
            role = (await loadSettings()).role
        } catch {
            role = "none"
        }
    }
    const d = await getDesk()
    return {
        unlocked: key !== null,
        role,
        officeRunning: node !== null,
        deviceId: await deviceId(me.publicKey),
        lanAddresses: lanAddresses(),
        pending: d.listPending().map((p) => ({ deviceId: p.deviceId, deviceName: p.deviceName, safetyCode: p.safetyCode })),
        devices: d.getRegistry().devices.map((r) => ({ deviceId: r.deviceId, deviceName: r.deviceName, approvedAt: r.approvedAt, revokedAt: r.revokedAt ?? null }))
    }
}

export async function receiveChurchSync(e: IpcMainEvent, msg: any): Promise<void> {
    if (typeof msg !== "object" || msg === null || typeof msg.id !== "string" || typeof msg.action !== "string") {
        e.reply(CHURCH_SYNC_CHANNEL, { id: null, ok: false, error: GENERIC_ERROR })
        return
    }
    const id: string = msg.id
    try {
        let result: unknown
        switch (msg.action) {
            case "status":
                result = await status()
                break
            case "startOffice":
                result = await startOffice()
                break
            case "stopOffice":
                await stopChurchSync()
                result = await status()
                break
            case "approve": {
                if (typeof msg.deviceId !== "string") throw new Error("Unknown device.")
                const d = await getDesk()
                const outcome = await d.approve(msg.deviceId, new Date())
                if (outcome === "approved") await saveDeviceRegistry(churchDir, d.getRegistry())
                const after = (await status()) as object
                result = { outcome, ...after }
                break
            }
            case "decline": {
                if (typeof msg.deviceId !== "string") throw new Error("Unknown device.")
                ;(await getDesk()).decline(msg.deviceId)
                result = await status()
                break
            }
            case "revoke": {
                if (typeof msg.deviceId !== "string") throw new Error("Unknown device.")
                const d = await getDesk()
                d.revoke(msg.deviceId, new Date())
                await saveDeviceRegistry(churchDir, d.getRegistry())
                result = await status()
                break
            }
            default:
                e.reply(CHURCH_SYNC_CHANNEL, { id, ok: false, error: "Unknown church sync action." })
                return
        }
        e.reply(CHURCH_SYNC_CHANNEL, { id, ok: true, result })
    } catch (err) {
        const error = err instanceof Error && err.message !== "" ? err.message : GENERIC_ERROR
        e.reply(CHURCH_SYNC_CHANNEL, { id, ok: false, error })
    }
}
