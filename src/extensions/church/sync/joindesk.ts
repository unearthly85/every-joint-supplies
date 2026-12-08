import { getSodium, type Sodium } from "../crypto/sodium"
import type { ChurchKeyFile } from "../crypto/orgKey"
import { approveDevice, deviceId, revokeDevice, safetyCode, sealChurchKeyForDevice, type DeviceKeyPair, type DeviceRegistry, type JoinRequest, type SealedChurchKey } from "./devices"

export type ChurchKeySource = () => Promise<Uint8Array | null>

export type JoinWireRequest = { op: "joinHello" } | { op: "joinAsk"; request: JoinRequest } | { op: "joinCheck"; devicePublicKey: string }

export type JoinWireReply = { ok: true; officePublicKey: string; officeDeviceId: string } | { ok: true; status: "pending" | "approved-locked" | "revoked" | "unknown" } | { ok: true; status: "approved"; sealed: SealedChurchKey; keyFile: ChurchKeyFile | null } | { ok: false; error: "bad-request" }

export interface PendingJoin {
    deviceId: string
    deviceName: string
    safetyCode: string
    request: JoinRequest
}

const MAX_PENDING = 20
const MAX_NAME = 80

export function isJoinWireRequest(msg: unknown): msg is JoinWireRequest {
    if (typeof msg !== "object" || msg === null) return false
    const op = (msg as { op?: unknown }).op
    return op === "joinHello" || op === "joinAsk" || op === "joinCheck"
}

function decodeB64(s: Sodium, encoded: unknown, length: number): Uint8Array | null {
    if (typeof encoded !== "string" || encoded.length === 0) return null
    try {
        const bytes = s.from_base64(encoded, s.base64_variants.ORIGINAL)
        return bytes.length === length ? bytes : null
    } catch {
        return null
    }
}

export class JoinDesk {
    private readonly office: DeviceKeyPair
    private readonly churchKey: ChurchKeySource
    private registry: DeviceRegistry
    private readonly pending = new Map<string, PendingJoin>()
    private readonly sealedFor = new Map<string, SealedChurchKey>()

    private readonly keyFile: () => Promise<ChurchKeyFile | null>

    constructor(opts: { office: DeviceKeyPair; churchKey: ChurchKeySource; registry?: DeviceRegistry; keyFile?: () => Promise<ChurchKeyFile | null> }) {
        this.keyFile = opts.keyFile ?? (() => Promise.resolve(null))
        this.office = opts.office
        this.churchKey = opts.churchKey
        this.registry = opts.registry ?? { v: 1, devices: [] }
    }

    getRegistry(): DeviceRegistry {
        return JSON.parse(JSON.stringify(this.registry)) as DeviceRegistry
    }

    listPending(): PendingJoin[] {
        return [...this.pending.values()]
    }

    private recordFor(publicKeyB64: string) {
        return this.registry.devices.find((d) => d.publicKey === publicKeyB64)
    }

    async handle(msg: JoinWireRequest): Promise<JoinWireReply> {
        const s = await getSodium()
        try {
            if (msg.op === "joinHello") {
                return { ok: true, officePublicKey: s.to_base64(this.office.publicKey, s.base64_variants.ORIGINAL), officeDeviceId: await deviceId(this.office.publicKey) }
            }
            if (msg.op === "joinAsk") {
                const request = msg.request as JoinRequest | undefined
                if (typeof request !== "object" || request === null || request.v !== 1 || typeof request.deviceName !== "string") return { ok: false, error: "bad-request" }
                const deviceKey = decodeB64(s, request.devicePublicKey, 32)
                if (deviceKey === null || decodeB64(s, request.nonce, 16) === null) return { ok: false, error: "bad-request" }
                const id = await deviceId(deviceKey)
                const record = this.recordFor(request.devicePublicKey)
                if (record !== undefined) return await this.statusOf(id, record.revokedAt !== undefined)
                if (!this.pending.has(id) && this.pending.size < MAX_PENDING) {
                    const code = await safetyCode(this.office.publicKey, request)
                    this.pending.set(id, { deviceId: id, deviceName: request.deviceName.slice(0, MAX_NAME), safetyCode: code, request })
                }
                return { ok: true, status: "pending" }
            }
            if (msg.op === "joinCheck") {
                const deviceKey = decodeB64(s, msg.devicePublicKey, 32)
                if (deviceKey === null) return { ok: false, error: "bad-request" }
                const record = this.recordFor(msg.devicePublicKey)
                if (record === undefined) return { ok: true, status: this.pending.has(await deviceId(deviceKey)) ? "pending" : "unknown" }
                return await this.statusOf(await deviceId(deviceKey), record.revokedAt !== undefined)
            }
        } catch {
            return { ok: false, error: "bad-request" }
        }
        return { ok: false, error: "bad-request" }
    }

    private async statusOf(id: string, revoked: boolean): Promise<JoinWireReply> {
        if (revoked) return { ok: true, status: "revoked" }
        const sealed = this.sealedFor.get(id)
        return sealed === undefined ? { ok: true, status: "approved-locked" } : { ok: true, status: "approved", sealed, keyFile: await this.keyFile() }
    }

    async approve(id: string, now: Date): Promise<"approved" | "locked" | "unknown"> {
        const pending = this.pending.get(id)
        if (pending === undefined) return "unknown"
        const key = await this.churchKey()
        if (key === null) return "locked"
        const s = await getSodium()
        this.sealedFor.set(id, await sealChurchKeyForDevice(key, decodeB64(s, pending.request.devicePublicKey, 32) as Uint8Array))
        this.registry = await approveDevice(this.registry, pending.request, now)
        this.pending.delete(id)
        return "approved"
    }

    decline(id: string): void {
        this.pending.delete(id)
    }

    revoke(id: string, now: Date): void {
        this.registry = revokeDevice(this.registry, id, now)
        this.sealedFor.delete(id)
    }
}
