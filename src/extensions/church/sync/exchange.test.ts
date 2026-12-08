import { describe, expect, it } from "vitest"
import { newKey } from "../crypto/envelope"
import { memoryFolder } from "../crypto/vault"
import { memoryLink, serveFolder, syncWith, type SyncLink } from "./exchange"
import { listVersions, storeVersion } from "./replica"
import { makeVersion, parseVersionFileName, sealVersion, versionFileName } from "./versions"

const recordId = "sunday-1"
const device = "office-pc"

/** Two replicas that share v1 (the same bytes, pulled from a common source) and then fork: v2 on A, v3 on B. */
async function forkedFolders(): Promise<{ key: Uint8Array; a: ReturnType<typeof memoryFolder>; b: ReturnType<typeof memoryFolder> }> {
    const key = await newKey()
    const a = memoryFolder()
    const b = memoryFolder()
    const v1 = await makeVersion(key, "order", recordId, { title: "Common cut" }, [], device, 1)
    await storeVersion(a, key, "order", recordId, v1)
    await syncWith(b, serveFolder(a))
    const v2 = await makeVersion(key, "order", recordId, { title: "Office cut" }, [v1.stamp.id], device, 2)
    const v3 = await makeVersion(key, "order", recordId, { title: "Lobby cut" }, [v1.stamp.id], "lobby-pc", 2)
    await storeVersion(a, key, "order", recordId, v2)
    await storeVersion(b, key, "order", recordId, v3)
    return { key, a, b }
}

describe("syncWith", () => {
    it("pulls and pushes both sides of a fork until both folders hold every version", async () => {
        const { a, b } = await forkedFolders()
        const result = await syncWith(a, serveFolder(b))
        expect(result).toEqual({ pulled: 1, pushed: 1, conflicts: [], reachable: true })
        const aNames = (await listVersions(a)).map((l) => l.name).sort()
        const bNames = (await listVersions(b)).map((l) => l.name).sort()
        expect(aNames).toEqual(bNames)
        expect(aNames).toHaveLength(3)
        for (const name of aNames) expect(a.files.get(name)).toBe(b.files.get(name))
    })

    it("moves nothing when both sides already hold the same versions", async () => {
        const { a, b } = await forkedFolders()
        await syncWith(a, serveFolder(b))
        const aFiles = [...a.files]
        const bFiles = [...b.files]
        const again = await syncWith(a, serveFolder(b))
        expect(again).toEqual({ pulled: 0, pushed: 0, conflicts: [], reachable: true })
        expect([...a.files]).toEqual(aFiles)
        expect([...b.files]).toEqual(bFiles)
    })

    it("lists a name with different content on both sides as a conflict and overwrites neither", async () => {
        const key = await newKey()
        const a = memoryFolder()
        const b = memoryFolder()
        const name = await versionFileName(key, "order", recordId, "c".repeat(32))
        const left = await makeVersion(key, "order", recordId, { title: "Left cut" }, [], device, 1)
        const right = await makeVersion(key, "order", recordId, { title: "Right cut" }, [], device, 1)
        const leftBytes = await sealVersion(key, "order", recordId, left)
        const rightBytes = await sealVersion(key, "order", recordId, right)
        await a.write(name, leftBytes)
        await b.write(name, rightBytes)
        const result = await syncWith(a, serveFolder(b))
        expect(result.reachable).toBe(true)
        expect(result.conflicts).toEqual([name])
        expect(result.pulled).toBe(0)
        expect(result.pushed).toBe(0)
        expect(a.files.get(name)).toBe(leftBytes)
        expect(b.files.get(name)).toBe(rightBytes)
    })

    it("keeps what it pulled and reports reachable false when the link dies mid-sync", async () => {
        const key = await newKey()
        const a = memoryFolder()
        const b = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "First" }, [], device, 1)
        const v2 = await makeVersion(key, "order", recordId, { title: "Second" }, [v1.stamp.id], device, 2)
        await storeVersion(b, key, "order", recordId, v1)
        await storeVersion(b, key, "order", recordId, v2)
        const serving = serveFolder(b)
        let gets = 0
        const halfUp: SyncLink = {
            async request(msg) {
                if (msg.op === "get" && ++gets > 1) throw new Error("link died")
                return serving.request(msg)
            }
        }
        const result = await syncWith(a, halfUp)
        expect(result.reachable).toBe(false)
        expect(result.pulled).toBe(1)
        expect(await listVersions(a)).toHaveLength(1)
        expect(await listVersions(b)).toHaveLength(2)
    })

    it("reports reachable false without throwing when the link rejects", async () => {
        const key = await newKey()
        const a = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Mine" }, [], device, 1)
        await storeVersion(a, key, "order", recordId, v1)
        const down: SyncLink = {
            async request() {
                throw new Error("link down")
            }
        }
        const result = await syncWith(a, down)
        expect(result).toEqual({ pulled: 0, pushed: 0, conflicts: [], reachable: false })
    })

    it("reports reachable false when the remote lists a name it cannot hand over", async () => {
        const a = memoryFolder()
        const lying: SyncLink = {
            async request(msg) {
                if (msg.op === "list") return { ok: true, names: ["order-" + "a".repeat(32) + "." + "b".repeat(32) + ".ejs"] }
                return { ok: true, content: null }
            }
        }
        const result = await syncWith(a, lying)
        expect(result).toEqual({ pulled: 0, pushed: 0, conflicts: [], reachable: false })
    })
})

describe("serveFolder", () => {
    it("lists only the version file names and ignores anything else", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const name = await versionFileName(key, "order", recordId, "d".repeat(32))
        await folder.write(name, "a sealed version")
        await folder.write("church-key.json", "{}")
        expect(await serveFolder(folder).request({ op: "list" })).toEqual({ ok: true, names: [name] })
    })

    it("gets a version file, or null when it is missing", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const name = await versionFileName(key, "order", recordId, "d".repeat(32))
        await folder.write(name, "a sealed version")
        const link = serveFolder(folder)
        expect(await link.request({ op: "get", name })).toEqual({ ok: true, content: "a sealed version" })
        const other = await versionFileName(key, "order", recordId, "e".repeat(32))
        expect(await link.request({ op: "get", name: other })).toEqual({ ok: true, content: null })
    })

    it("puts immutably: the same content again is ok, different content is refused", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const name = await versionFileName(key, "order", recordId, "d".repeat(32))
        const link = serveFolder(folder)
        expect((await link.request({ op: "put", name, content: "first bytes" })).ok).toBe(true)
        expect((await link.request({ op: "put", name, content: "first bytes" })).ok).toBe(true)
        expect((await link.request({ op: "put", name, content: "different bytes" })).ok).toBe(false)
        expect(folder.files.get(name)).toBe("first bytes")
    })

    it("refuses a name that does not parse as a version file name and writes nothing", async () => {
        const folder = memoryFolder()
        const link = serveFolder(folder)
        expect((await link.request({ op: "put", name: "../evil.ejs", content: "whatever" })).ok).toBe(false)
        expect((await link.request({ op: "put", name: "song.show", content: "whatever" })).ok).toBe(false)
        expect((await link.request({ op: "get", name: "song.show" })).ok).toBe(false)
        expect(folder.files.size).toBe(0)
    })
})

describe("memoryLink", () => {
    it("serves a folder over an in-memory link", async () => {
        const key = await newKey()
        const a = memoryFolder()
        const b = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Loopback" }, [], device, 1)
        await storeVersion(a, key, "order", recordId, v1)
        const result = await syncWith(b, memoryLink(a))
        expect(result).toEqual({ pulled: 1, pushed: 0, conflicts: [], reachable: true })
        expect(await listVersions(b)).toHaveLength(1)
    })
})

describe("ciphertext only", () => {
    it("moves only ciphertext: nothing in the peer folder mentions the song or the record", async () => {
        const key = await newKey()
        const a = memoryFolder()
        const b = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { name: "Lantern Hymn", text: "Little lantern on the hill" }, [], device, 1)
        const v2 = await makeVersion(key, "order", recordId, { name: "Lantern Hymn", text: "Little lantern on the hill, second verse" }, [v1.stamp.id], device, 2)
        await storeVersion(a, key, "order", recordId, v1)
        await storeVersion(a, key, "order", recordId, v2)
        const result = await syncWith(a, serveFolder(b))
        expect(result.pulled).toBe(0)
        expect(result.pushed).toBe(2)
        expect(b.files.size).toBe(2)
        for (const [name, content] of b.files) {
            expect(parseVersionFileName(name)).not.toBeNull()
            expect(name).not.toContain("Lantern")
            expect(name).not.toContain(recordId)
            expect(content).not.toContain("Lantern")
            expect(content).not.toContain("lantern")
            expect(content).not.toContain(recordId)
        }
    })
})
