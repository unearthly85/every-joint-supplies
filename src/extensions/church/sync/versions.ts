import { EnvelopeError, envelopeToString, openText, parseEnvelope, sealText } from "../crypto/envelope"
import { getSodium } from "../crypto/sodium"
import { deriveSubkeys, recordTag, type RecordKind } from "../crypto/vault"

/**
 * The stamp that gives a version its identity: a content address (id), the
 * version ids it builds on (parents), the device that made it, and a
 * per-device sequence number. Two people editing at the same time produce
 * different ids with the same parents, so sync can spot the conflict.
 */
export interface VersionStamp {
    id: string
    parents: string[]
    device: string
    seq: number
}

/**
 * One version of a service record: a stamp, the content, and an optional
 * tombstone. This whole record is what gets encrypted; a node or host folder
 * only ever sees the file name and opaque bytes.
 */
export interface VersionedRecord<T> {
    ejsSync: 1
    stamp: VersionStamp
    deleted?: true
    data: T
}

/**
 * JSON with object keys sorted recursively; arrays keep their order. It is
 * formatting only, so the same value always produces the same string.
 */
export function canonicalJson(x: unknown): string {
    return JSON.stringify(sortKeys(x))
}

function sortKeys(x: unknown): unknown {
    if (Array.isArray(x)) return x.map(sortKeys)
    if (typeof x === "object" && x !== null) {
        const source = x as Record<string, unknown>
        const sorted: Record<string, unknown> = {}
        for (const key of Object.keys(source).sort()) {
            sorted[key] = sortKeys(source[key])
        }
        return sorted
    }
    return x
}

/**
 * The version id: BLAKE2b-128 (16 bytes, hex) of a canonical string of the
 * stamp without its id plus the content, keyed with the church's TAG subkey,
 * so ids differ per church.
 */
async function computeVersionId(churchKey: Uint8Array, kind: RecordKind, recordId: string, parents: string[], device: string, seq: number, data: unknown, deleted: boolean): Promise<string> {
    const s = await getSodium()
    const { tag } = await deriveSubkeys(churchKey)
    const canonical = canonicalJson({ kind, recordId, stamp: { parents, device, seq }, deleted, data })
    return s.to_hex(s.crypto_generichash(16, s.from_string(canonical), tag))
}

/**
 * Build a version of a record: compute its stamp (with the id) and keep the
 * content. `deleted` marks a tombstone. Pure data; nothing is encrypted here.
 */
export async function makeVersion<T>(churchKey: Uint8Array, kind: RecordKind, recordId: string, data: T, parents: string[], device: string, seq: number, deleted = false): Promise<VersionedRecord<T>> {
    const id = await computeVersionId(churchKey, kind, recordId, parents, device, seq, data, deleted)
    const record: VersionedRecord<T> = { ejsSync: 1, stamp: { id, parents, device, seq }, data }
    if (deleted) record.deleted = true
    return record
}

/**
 * The envelope context that binds a version file to its record. This is the
 * same one-line format vault.ts uses; vault.ts does not export its helper, so
 * it is duplicated here rather than changing vault.ts.
 */
function recordCtx(kind: RecordKind, tag: string): string {
    return "ejs:svc:" + kind + ":" + tag
}

/**
 * Seal a version under the church key. The context binds it to the record's
 * kind and tag, so a version file copied under another record fails to open.
 */
export async function sealVersion(churchKey: Uint8Array, kind: RecordKind, recordId: string, v: VersionedRecord<unknown>): Promise<string> {
    const tag = await recordTag(churchKey, kind, recordId)
    const { enc } = await deriveSubkeys(churchKey)
    const env = await sealText(enc, JSON.stringify(v), recordCtx(kind, tag))
    return envelopeToString(env)
}

/**
 * Open a sealed version with the key, kind, and record id it was sealed with.
 * Throws EnvelopeError if any of them do not match, the data was changed, the
 * format is wrong, or the stamp id does not recompute.
 */
export async function openVersion<T>(churchKey: Uint8Array, kind: RecordKind, recordId: string, text: string): Promise<VersionedRecord<T>> {
    const tag = await recordTag(churchKey, kind, recordId)
    const { enc } = await deriveSubkeys(churchKey)
    const env = parseEnvelope(text)
    const plain = await openText(enc, env, recordCtx(kind, tag))
    const v = JSON.parse(plain) as VersionedRecord<T>
    if (v.ejsSync !== 1) throw new EnvelopeError()
    const id = await computeVersionId(churchKey, kind, recordId, v.stamp.parents, v.stamp.device, v.stamp.seq, v.data, v.deleted === true)
    if (id !== v.stamp.id) throw new EnvelopeError()
    return v
}

/**
 * The file name for a version: kind, a dash, the record tag, a dot, the
 * version id, and ".ejs". Stable for the same key, kind, record, and version.
 */
export async function versionFileName(churchKey: Uint8Array, kind: RecordKind, recordId: string, versionId: string): Promise<string> {
    const tag = await recordTag(churchKey, kind, recordId)
    return kind + "-" + tag + "." + versionId + ".ejs"
}

/**
 * Split a version file name back into its parts, or null when it is not a
 * version file name (for example a P0-10 single-record name or a path).
 */
export function parseVersionFileName(name: string): { kind: RecordKind; tag: string; versionId: string } | null {
    const m = /^(show|project|order)-([0-9a-f]{32})\.([0-9a-f]{32})\.ejs$/.exec(name)
    if (!m) return null
    return { kind: m[1] as RecordKind, tag: m[2], versionId: m[3] }
}
