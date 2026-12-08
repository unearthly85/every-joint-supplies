import type { HostFolder } from "../crypto/vault"
import { parseVersionFileName } from "./versions"

/** One request of the sync exchange: list the folder, read one version file, or write one version file. */
export type SyncRequest = { op: "list" } | { op: "get"; name: string } | { op: "put"; name: string; content: string }

/** The reply to a SyncRequest: the version names for list, the file content for get (null when missing), or a plain error. */
export type SyncResponse = { ok: true; names?: string[]; content?: string | null } | { ok: false; error: string }

/** An abstract link between two replicas: one request in, one reply out. In-process for the tests; a localhost transport comes later (n7). */
export interface SyncLink {
    request(msg: SyncRequest): Promise<SyncResponse>
}

/** The outcome of one sync exchange: how many version files moved each way, which names hold different content on both sides, and whether the link answered. */
export interface SyncResult {
    pulled: number
    pushed: number
    conflicts: string[]
    reachable: boolean
}

/**
 * A SyncLink that serves one host folder. `list` answers with the names that
 * parse as version file names; `get` answers with the file content, or null
 * when the file is missing; `put` writes immutably, the way storeVersion does:
 * the same content again is ok, different content under an existing name is
 * not. Any name that does not parse as a version file name is refused, so a
 * peer cannot write "../x" or a plain .show file into the folder.
 */
export function serveFolder(folder: HostFolder): SyncLink {
    return {
        async request(msg) {
            if (msg.op === "list") {
                const names: string[] = []
                for (const name of await folder.list()) {
                    if (parseVersionFileName(name) !== null) names.push(name)
                }
                return { ok: true, names }
            }
            if (parseVersionFileName(msg.name) === null) return { ok: false, error: "That name is not a version file name." }
            if (msg.op === "get") return { ok: true, content: await folder.read(msg.name) }
            const existing = await folder.read(msg.name)
            if (existing !== null && existing !== msg.content) return { ok: false, error: "A different version is already stored under this name." }
            await folder.write(msg.name, msg.content)
            return { ok: true }
        }
    }
}

/** A SyncLink over an in-memory folder — an alias of serveFolder for the loopback tests. */
export function memoryLink(folder: HostFolder): SyncLink {
    return serveFolder(folder)
}

/** One request that must succeed: a reply that is not ok turns into a throw, so one catch covers the whole exchange. */
async function ask(link: SyncLink, msg: SyncRequest): Promise<Extract<SyncResponse, { ok: true }>> {
    const reply = await link.request(msg)
    if (!reply.ok) throw new Error(reply.error)
    return reply
}

/**
 * One sync exchange between a local folder and a remote folder over a link:
 * pull the version names we lack, push the names the remote lacks, and list
 * the names both sides hold with different content as conflicts instead of
 * overwriting either. Only ciphertext version files move and nothing is ever
 * deleted. When the link throws, rejects, or answers with an error, the
 * exchange stops and returns reachable: false with what was done so far —
 * "not synced yet".
 */
export async function syncWith(local: HostFolder, link: SyncLink): Promise<SyncResult> {
    const result: SyncResult = { pulled: 0, pushed: 0, conflicts: [], reachable: true }
    try {
        const list = await ask(link, { op: "list" })
        const remote = new Set((list.names ?? []).filter((name) => parseVersionFileName(name) !== null))
        const mine = new Set((await local.list()).filter((name) => parseVersionFileName(name) !== null))
        for (const name of remote) {
            if (mine.has(name)) continue
            const got = await ask(link, { op: "get", name })
            if (typeof got.content !== "string") {
                result.reachable = false
                return result
            }
            await local.write(name, got.content)
            result.pulled++
        }
        for (const name of mine) {
            if (remote.has(name)) continue
            const content = await local.read(name)
            if (content === null) continue
            await ask(link, { op: "put", name, content })
            result.pushed++
        }
        for (const name of mine) {
            if (!remote.has(name)) continue
            const got = await ask(link, { op: "get", name })
            const localContent = await local.read(name)
            if (localContent !== null && got.content !== null && localContent !== got.content) result.conflicts.push(name)
        }
    } catch {
        result.reachable = false
    }
    result.conflicts.sort()
    return result
}
