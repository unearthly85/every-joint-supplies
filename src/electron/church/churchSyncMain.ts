import type { IpcMainEvent } from "electron"
import { join } from "node:path"
import { diskFolder, loadChurchKeyFile } from "../../extensions/church/crypto/disk"
import { getSodium } from "../../extensions/church/crypto/sodium"
import { deviceId, makeJoinRequest, openSealedChurchKey, safetyCode, type DeviceKeyPair } from "../../extensions/church/sync/devices"
import { advertiseNode, joinInfoForLan, lanAddresses, LAN_LISTEN_HOST, nodeUrl } from "../../extensions/church/sync/discovery"
import { syncWith } from "../../extensions/church/sync/exchange"
import { decodeJoinCode, encodeJoinCode, newAccessKey } from "../../extensions/church/sync/joincode"
import { joinNode } from "../../extensions/church/sync/joinclient"
import { JoinDesk } from "../../extensions/church/sync/joindesk"
import type { MergeResult } from "../../extensions/church/sync/merge"
import { loadDeviceRegistry, loadOrCreateDeviceKeyPair, saveDeviceRegistry, type SyncSettings } from "../../extensions/church/sync/nodestore"
import { loadSettingsForThisComputer, saveSettingsForThisComputer } from "../../extensions/church/sync/joinsettings"
import { commitResolution, reconcileService } from "../../extensions/church/sync/reconcile"
import { applyPicks, conflictRows, type Pick } from "../../extensions/church/sync/conflictview"
import { connectNode, startNodeServer } from "../../extensions/church/sync/transport"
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
let pendingMerge: { recordId: string; result: MergeResult; parents: string[] } | null = null
let joinState: { request: Awaited<ReturnType<typeof makeJoinRequest>>; officePublicKey: string; url: string; accessKey: Uint8Array } | null = null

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
    if (settings === null) {
        const loaded = await loadSettingsForThisComputer(churchDir, key, (await device()).privateKey)
        if (loaded === null) throw new Error("The saved sync settings could not be read.")
        settings = loaded
    }
    return settings
}

async function saveSettings(): Promise<void> {
    if (settings !== null) await saveSettingsForThisComputer(churchDir, await churchKeyOrNull(), (await device()).privateKey, settings)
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

async function fromB64(text: string): Promise<Uint8Array> {
    const s = await getSodium()
    return s.from_base64(text, s.base64_variants.ORIGINAL)
}

async function syncNow(): Promise<unknown> {
    const current = await loadSettings()
    if (current.accessKey === null || current.join === null) return { reachable: false, pulled: 0, pushed: 0, conflicts: [] }
    return syncWith(replica, connectNode({ url: nodeUrl(current.join.host, current.join.port), accessKey: await keyBytes(current.accessKey), timeoutMs: 5000 }))
}

async function checkConflicts(recordId: string): Promise<unknown> {
    const key = await churchKeyOrNull()
    if (key === null) throw new Error("Unlock the church files first.")
    const outcome = await reconcileService(replica, key, recordId)
    if (outcome.status !== "merged") {
        pendingMerge = null
        return { status: outcome.status, rows: [] }
    }
    if (outcome.result.conflicts.length === 0) {
        await commitResolution(replica, key, recordId, outcome.result.merged, outcome.parents, await deviceId((await device()).publicKey), Date.now())
        pendingMerge = null
        return { status: "merged", rows: [] }
    }
    pendingMerge = { recordId, result: outcome.result, parents: outcome.parents }
    return { status: "conflict", rows: conflictRows(outcome.result) }
}

async function resolveConflicts(picks: Record<string, Pick>): Promise<unknown> {
    const key = await churchKeyOrNull()
    if (key === null) throw new Error("Unlock the church files first.")
    if (pendingMerge === null) throw new Error("There is no conflict to settle.")
    const result = applyPicks(pendingMerge.result, picks)
    pendingMerge = { ...pendingMerge, result }
    if (result.conflicts.length > 0) return { status: "conflict", rows: conflictRows(result) }
    await commitResolution(replica, key, pendingMerge.recordId, result.merged, pendingMerge.parents, await deviceId((await device()).publicKey), Date.now())
    pendingMerge = null
    return { status: "settled", rows: [] }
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
            case "joinWithCode": {
                if (typeof msg.code !== "string") throw new Error("Type the join code.")
                const info = decodeJoinCode(msg.code)
                if (info === null) throw new Error("That join code could not be read. Check it and try again.")
                const current = await loadSettings()
                const accessKey = await keyBytes(info.accessKey)
                const request = await makeJoinRequest(current.deviceName || "Church computer", await device())
                const url = nodeUrl(info.host, info.port)
                const client = joinNode({ url, accessKey, timeoutMs: 5000 })
                const hello = await client.ask({ op: "joinHello" })
                if (!hello.ok || !("officePublicKey" in hello)) throw new Error("The church office computer did not answer.")
                await client.ask({ op: "joinAsk", request })
                joinState = { request, officePublicKey: hello.officePublicKey, url, accessKey }
                current.role = "editor"
                current.accessKey = info.accessKey
                current.join = { host: info.host, port: info.port }
                await saveSettings()
                result = { safetyCode: await safetyCode(await fromB64(hello.officePublicKey), request) }
                break
            }
            case "joinPoll": {
                if (joinState === null) throw new Error("Ask to join first.")
                const reply = await joinNode({ url: joinState.url, accessKey: joinState.accessKey, timeoutMs: 5000 }).ask({ op: "joinCheck", devicePublicKey: joinState.request.devicePublicKey })
                if (reply.ok && "status" in reply && reply.status === "approved") {
                    const churchKey = await openSealedChurchKey(reply.sealed, await device())
                    if (reply.keyFile !== null) {
                        await getChurchKeys().adoptChurchKey(churchKey, reply.keyFile)
                        settings = null
                        await loadSettings()
                    }
                    result = { status: "approved", adopted: reply.keyFile !== null }
                } else {
                    result = { status: reply.ok && "status" in reply ? reply.status : "unknown" }
                }
                break
            }
            case "syncNow":
                result = await syncNow()
                break
            case "checkConflicts":
                if (typeof msg.recordId !== "string") throw new Error("Choose a Sunday.")
                result = await checkConflicts(msg.recordId)
                break
            case "resolveConflicts":
                result = await resolveConflicts((msg.picks ?? {}) as Record<string, Pick>)
                break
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
