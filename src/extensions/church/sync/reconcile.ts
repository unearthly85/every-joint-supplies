import { recordTag, type HostFolder, type RecordKind } from "../crypto/vault"
import type { ChurchService } from "../service/model"
import { commonAncestors } from "./graph"
import { mergeServices, type MergeResult } from "./merge"
import { recordHeads, storeVersion } from "./replica"
import { canonicalJson, makeVersion, openVersion, parseVersionFileName, type VersionedRecord } from "./versions"

export type ReconcileOutcome = { status: "none" } | { status: "one"; head: VersionedRecord<ChurchService> } | { status: "merged"; mine: VersionedRecord<ChurchService>; theirs: VersionedRecord<ChurchService>; base: VersionedRecord<ChurchService> | null; result: MergeResult; parents: string[] } | { status: "too-many-heads"; count: number }

async function versionsOf(folder: HostFolder, churchKey: Uint8Array, kind: RecordKind, recordId: string): Promise<VersionedRecord<ChurchService>[]> {
    const tag = await recordTag(churchKey, kind, recordId)
    const out: VersionedRecord<ChurchService>[] = []
    for (const name of await folder.list()) {
        const parsed = parseVersionFileName(name)
        if (parsed === null || parsed.kind !== kind || parsed.tag !== tag) continue
        try {
            out.push(await openVersion<ChurchService>(churchKey, kind, recordId, (await folder.read(name)) ?? ""))
        } catch {
            // unreadable files are counted by recordHeads; here they are skipped
        }
    }
    return out
}

function orderHeads(a: VersionedRecord<ChurchService>, b: VersionedRecord<ChurchService>): [VersionedRecord<ChurchService>, VersionedRecord<ChurchService>] {
    const ka = a.stamp.device + "/" + a.stamp.id
    const kb = b.stamp.device + "/" + b.stamp.id
    return ka <= kb ? [a, b] : [b, a]
}

export async function reconcileService(folder: HostFolder, churchKey: Uint8Array, recordId: string): Promise<ReconcileOutcome> {
    const found = await recordHeads(folder, churchKey, "order", recordId)
    const heads = found.heads as VersionedRecord<ChurchService>[]
    if (heads.length === 0) return { status: "none" }
    if (heads.length === 1) return { status: "one", head: heads[0] }
    if (heads.length > 2) return { status: "too-many-heads", count: heads.length }
    const [mine, theirs] = orderHeads(heads[0], heads[1])
    const all = await versionsOf(folder, churchKey, "order", recordId)
    const lcas = commonAncestors(
        all.map((v) => v.stamp),
        mine.stamp.id,
        theirs.stamp.id
    )
    const base = lcas.length === 1 ? (all.find((v) => v.stamp.id === lcas[0]) ?? null) : null
    const result = mergeServices(base?.data ?? null, mine.data, theirs.data)
    return { status: "merged", mine, theirs, base, result, parents: [mine.stamp.id, theirs.stamp.id].sort() }
}

export async function commitResolution(folder: HostFolder, churchKey: Uint8Array, recordId: string, resolved: ChurchService, parents: string[], device: string, seq: number): Promise<string> {
    const v = await makeVersion<ChurchService>(churchKey, "order", recordId, JSON.parse(canonicalJson(resolved)) as ChurchService, parents, device, seq)
    await storeVersion(folder, churchKey, "order", recordId, v)
    return v.stamp.id
}
