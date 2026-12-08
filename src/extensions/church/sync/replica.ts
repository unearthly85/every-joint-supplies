import { recordTag, type HostFolder, type RecordKind } from "../crypto/vault"
import { heads } from "./graph"
import { canonicalJson, openVersion, parseVersionFileName, sealVersion, versionFileName, type VersionedRecord } from "./versions"

/** One version file in a host folder: its file name, plus the kind, record tag, and version id parsed from that name. */
export interface VersionListing {
    name: string
    kind: RecordKind
    tag: string
    versionId: string
}

/** The result of recordHeads: the head versions of one record, and how many of its version files could not be opened. */
export interface RecordHeads {
    heads: VersionedRecord<unknown>[]
    unreadable: number
}

/**
 * The version files in a folder: every name that parses as a version file
 * name, with its parsed parts, sorted by name. Other files in the folder (a
 * church key file, a P0-10 single-record file, anything else) are ignored.
 */
export async function listVersions(folder: HostFolder): Promise<VersionListing[]> {
    const listings: VersionListing[] = []
    for (const name of await folder.list()) {
        const parsed = parseVersionFileName(name)
        if (parsed !== null) listings.push({ name, kind: parsed.kind, tag: parsed.tag, versionId: parsed.versionId })
    }
    return listings.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/**
 * Seal one version and store it under its version file name; returns the
 * name. Versions are immutable: storing the same version again does nothing,
 * and storing different content under a name that already exists throws
 * instead of overwriting.
 */
export async function storeVersion(folder: HostFolder, churchKey: Uint8Array, kind: RecordKind, recordId: string, v: VersionedRecord<unknown>): Promise<string> {
    const name = await versionFileName(churchKey, kind, recordId, v.stamp.id)
    const existing = await folder.read(name)
    if (existing !== null) {
        let same = false
        try {
            same = canonicalJson(await openVersion<unknown>(churchKey, kind, recordId, existing)) === canonicalJson(v)
        } catch {
            same = false
        }
        if (same) return name
        throw new Error("A different version is already stored under this name.")
    }
    await folder.write(name, await sealVersion(churchKey, kind, recordId, v))
    return name
}

/**
 * Open one version from the folder by its version id. Null when the file is
 * not there; throws when it is there but cannot be opened (wrong key, wrong
 * record, or changed bytes).
 */
export async function readVersion<T>(folder: HostFolder, churchKey: Uint8Array, kind: RecordKind, recordId: string, versionId: string): Promise<VersionedRecord<T> | null> {
    const name = await versionFileName(churchKey, kind, recordId, versionId)
    const text = await folder.read(name)
    if (text === null) return null
    return openVersion<T>(churchKey, kind, recordId, text)
}

/**
 * The current heads of one record in the folder: every version file whose
 * name matches this record's kind and tag is opened, and the graph heads of
 * the versions that open are returned, sorted by version id. Files that fail
 * to open are counted in `unreadable` instead of throwing, so one corrupt
 * file never hides the rest of the record.
 */
export async function recordHeads(folder: HostFolder, churchKey: Uint8Array, kind: RecordKind, recordId: string): Promise<RecordHeads> {
    const tag = await recordTag(churchKey, kind, recordId)
    const versions: VersionedRecord<unknown>[] = []
    let unreadable = 0
    for (const name of await folder.list()) {
        const parsed = parseVersionFileName(name)
        if (parsed === null || parsed.kind !== kind || parsed.tag !== tag) continue
        try {
            versions.push(await openVersion<unknown>(churchKey, kind, recordId, (await folder.read(name)) ?? ""))
        } catch {
            unreadable++
        }
    }
    const byId = new Map(versions.map((v) => [v.stamp.id, v]))
    const headIds = heads(versions.map((v) => v.stamp))
    return { heads: headIds.map((id) => byId.get(id) as VersionedRecord<unknown>), unreadable }
}
