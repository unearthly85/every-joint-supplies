import { rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { diskFolder } from "../crypto/disk"
import { newKey } from "../crypto/envelope"
import { memoryFolder, recordFileName, recordTag } from "../crypto/vault"
import { listVersions, readVersion, recordHeads, storeVersion } from "./replica"
import { makeVersion, parseVersionFileName, versionFileName } from "./versions"

const recordId = "sunday-1"
const device = "office-pc"

describe("storeVersion and readVersion", () => {
    it("stores a version and reads it back", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "First cut" }, [], device, 1)
        const name = await storeVersion(folder, key, "order", recordId, v1)
        expect(name).toBe(await versionFileName(key, "order", recordId, v1.stamp.id))
        const opened = await readVersion<typeof v1.data>(folder, key, "order", recordId, v1.stamp.id)
        expect(opened).toEqual(v1)
    })

    it("returns null for a version that is not stored", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        expect(await readVersion(folder, key, "order", recordId, "c".repeat(32))).toBeNull()
    })

    it("storing the same version twice is fine and keeps the first file", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Same cut" }, [], device, 1)
        const name = await storeVersion(folder, key, "order", recordId, v1)
        const first = folder.files.get(name)
        const again = await storeVersion(folder, key, "order", recordId, v1)
        expect(again).toBe(name)
        expect(folder.files.get(name)).toBe(first)
    })

    it("throws when different content is stored under an existing version name", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Original cut" }, [], device, 1)
        await storeVersion(folder, key, "order", recordId, v1)
        const swapped = { ...v1, data: { title: "Swapped cut" } }
        await expect(storeVersion(folder, key, "order", recordId, swapped)).rejects.toThrow("A different version is already stored under this name.")
    })

    it("throws when a garbage file sits under the version name", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Original cut" }, [], device, 1)
        const name = await storeVersion(folder, key, "order", recordId, v1)
        await folder.write(name, "not an envelope")
        await expect(storeVersion(folder, key, "order", recordId, v1)).rejects.toThrow("A different version is already stored under this name.")
    })
})

describe("recordHeads", () => {
    it("returns only v3 for the chain v1 <- v2 <- v3", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "First cut" }, [], device, 1)
        const v2 = await makeVersion(key, "order", recordId, { title: "Second cut" }, [v1.stamp.id], device, 2)
        const v3 = await makeVersion(key, "order", recordId, { title: "Third cut" }, [v2.stamp.id], device, 3)
        await storeVersion(folder, key, "order", recordId, v1)
        await storeVersion(folder, key, "order", recordId, v2)
        await storeVersion(folder, key, "order", recordId, v3)
        const result = await recordHeads(folder, key, "order", recordId)
        expect(result.unreadable).toBe(0)
        expect(result.heads.map((h) => h.stamp.id)).toEqual([v3.stamp.id])
        expect(result.heads[0]?.data).toEqual({ title: "Third cut" })
    })

    it("returns both heads of a fork where v2 and v3 are children of v1", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Common cut" }, [], device, 1)
        const left = await makeVersion(key, "order", recordId, { title: "Left cut" }, [v1.stamp.id], device, 2)
        const right = await makeVersion(key, "order", recordId, { title: "Right cut" }, [v1.stamp.id], "lobby-pc", 2)
        await storeVersion(folder, key, "order", recordId, v1)
        await storeVersion(folder, key, "order", recordId, left)
        await storeVersion(folder, key, "order", recordId, right)
        const result = await recordHeads(folder, key, "order", recordId)
        expect(result.unreadable).toBe(0)
        expect(result.heads.map((h) => h.stamp.id).sort()).toEqual([left.stamp.id, right.stamp.id].sort())
    })

    it("ignores versions of other records and of other kinds", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Mine" }, [], device, 1)
        const otherRecord = await makeVersion(key, "order", "other-hymn", { title: "Other record" }, [], device, 1)
        const otherKind = await makeVersion(key, "show", recordId, { title: "Other kind" }, [], device, 1)
        await storeVersion(folder, key, "order", recordId, v1)
        await storeVersion(folder, key, "order", "other-hymn", otherRecord)
        await storeVersion(folder, key, "show", recordId, otherKind)
        const result = await recordHeads(folder, key, "order", recordId)
        expect(result.heads.map((h) => h.stamp.id)).toEqual([v1.stamp.id])
        expect(result.unreadable).toBe(0)
    })

    it("counts a garbage file with a matching name as unreadable instead of throwing", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "Real cut" }, [], device, 1)
        await storeVersion(folder, key, "order", recordId, v1)
        const garbageName = await versionFileName(key, "order", recordId, "b".repeat(32))
        await folder.write(garbageName, "this is not an envelope")
        const result = await recordHeads(folder, key, "order", recordId)
        expect(result.unreadable).toBe(1)
        expect(result.heads.map((h) => h.stamp.id)).toEqual([v1.stamp.id])
    })
})

describe("listVersions", () => {
    it("lists version files and ignores single-record files and other names", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { title: "One" }, [], device, 1)
        const v2 = await makeVersion(key, "show", recordId, { title: "Two" }, [], device, 1)
        await storeVersion(folder, key, "order", recordId, v1)
        await storeVersion(folder, key, "show", recordId, v2)
        await folder.write(await recordFileName(key, "order", recordId), "a sealed single record")
        await folder.write("church-key.json", "{}")
        const listings = await listVersions(folder)
        expect(listings).toHaveLength(2)
        const orderName = await versionFileName(key, "order", recordId, v1.stamp.id)
        expect(listings.find((l) => l.name === orderName)).toEqual({ name: orderName, kind: "order", tag: await recordTag(key, "order", recordId), versionId: v1.stamp.id })
        for (const l of listings) expect(parseVersionFileName(l.name)).not.toBeNull()
    })
})

describe("ciphertext only", () => {
    it("writes no plaintext into any file", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const v1 = await makeVersion(key, "order", recordId, { name: "Lantern Hymn", text: "Little lantern on the hill" }, [], device, 1)
        const v2 = await makeVersion(key, "order", recordId, { name: "Lantern Hymn", text: "Little lantern on the hill, second verse" }, [v1.stamp.id], device, 2)
        await storeVersion(folder, key, "order", recordId, v1)
        await storeVersion(folder, key, "order", recordId, v2)
        expect(folder.files.size).toBe(2)
        for (const [name, content] of folder.files) {
            expect(name).not.toContain("Lantern")
            expect(name).not.toContain(recordId)
            expect(content).not.toContain("Lantern")
            expect(content).not.toContain("lantern")
            expect(content).not.toContain(recordId)
        }
    })
})

describe("diskFolder round trip", () => {
    it("stores, lists, and reads versions in a real folder; the name passes the folder's name check", async () => {
        const key = await newKey()
        const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url))
        const dir = join(repoRoot, "node_modules", ".ejs-test", "replica-" + process.pid)
        const folder = diskFolder(dir)
        try {
            const v1 = await makeVersion(key, "order", recordId, { title: "On disk" }, [], device, 1)
            const v2 = await makeVersion(key, "order", recordId, { title: "On disk two" }, [v1.stamp.id], device, 2)
            const name = await storeVersion(folder, key, "order", recordId, v1)
            await storeVersion(folder, key, "order", recordId, v2)
            expect(parseVersionFileName(name)).not.toBeNull()
            const listings = await listVersions(folder)
            expect(listings).toHaveLength(2)
            expect(listings.map((l) => l.name)).toContain(name)
            const opened = await readVersion<typeof v1.data>(folder, key, "order", recordId, v1.stamp.id)
            expect(opened).toEqual(v1)
            const result = await recordHeads(folder, key, "order", recordId)
            expect(result.heads.map((h) => h.stamp.id)).toEqual([v2.stamp.id])
        } finally {
            await rm(dir, { recursive: true, force: true })
        }
    })
})

describe("sync barrel", () => {
    it("re-exports the replica API", async () => {
        const barrel = await import("./index")
        expect(barrel.listVersions).toBe(listVersions)
        expect(barrel.storeVersion).toBe(storeVersion)
        expect(barrel.readVersion).toBe(readVersion)
        expect(barrel.recordHeads).toBe(recordHeads)
    })
})
