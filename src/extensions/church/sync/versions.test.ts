import { describe, expect, it } from "vitest"
import { EnvelopeError, newKey } from "../crypto/envelope"
import { recordTag } from "../crypto/vault"
import { canonicalJson, makeVersion, openVersion, parseVersionFileName, sealVersion, versionFileName, type VersionedRecord } from "./versions"

const data = { name: "Lantern Hymn", text: "Little lantern on the hill" }
const recordId = "lantern-hymn"
const device = "office-pc"

describe("makeVersion stamp ids", () => {
    it("is stable for the same inputs", async () => {
        const key = await newKey()
        const a = await makeVersion(key, "show", recordId, data, ["p1"], device, 3)
        const b = await makeVersion(key, "show", recordId, data, ["p1"], device, 3)
        expect(a.stamp.id).toBe(b.stamp.id)
        expect(a.stamp.id).toMatch(/^[0-9a-f]{32}$/)
    })

    it("changes when data, parents, device, or seq change", async () => {
        const key = await newKey()
        const base = await makeVersion(key, "show", recordId, data, ["p1"], device, 3)
        const diffData = await makeVersion(key, "show", recordId, { name: "Other Hymn", text: "Different words here" }, ["p1"], device, 3)
        const diffParents = await makeVersion(key, "show", recordId, data, ["p2"], device, 3)
        const diffDevice = await makeVersion(key, "show", recordId, data, ["p1"], "lobby-pc", 3)
        const diffSeq = await makeVersion(key, "show", recordId, data, ["p1"], device, 4)
        expect(diffData.stamp.id).not.toBe(base.stamp.id)
        expect(diffParents.stamp.id).not.toBe(base.stamp.id)
        expect(diffDevice.stamp.id).not.toBe(base.stamp.id)
        expect(diffSeq.stamp.id).not.toBe(base.stamp.id)
    })
})

describe("seal and open versions", () => {
    it("seals and opens a version round trip", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const sealed = await sealVersion(key, "show", recordId, v)
        const opened = await openVersion<typeof data>(key, "show", recordId, sealed)
        expect(opened).toEqual(v)
        expect(opened.ejsSync).toBe(1)
        expect(opened.data).toEqual(data)
        expect(opened.stamp.id).toBe(v.stamp.id)
    })

    it("fails with another church key", async () => {
        const key = await newKey()
        const other = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const sealed = await sealVersion(key, "show", recordId, v)
        await expect(openVersion(other, "show", recordId, sealed)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("fails when opened as another record id", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const sealed = await sealVersion(key, "show", recordId, v)
        await expect(openVersion(key, "show", "other-record", sealed)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("fails when the ciphertext was tampered with", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const sealed = await sealVersion(key, "show", recordId, v)
        const env = JSON.parse(sealed) as { ct: string }
        const i = Math.floor(env.ct.length / 2)
        env.ct = env.ct.slice(0, i) + (env.ct[i] === "A" ? "B" : "A") + env.ct.slice(i + 1)
        await expect(openVersion(key, "show", recordId, JSON.stringify(env))).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("fails when the format version is not 1", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const wrongFormat = { ...v, ejsSync: 2 } as unknown as VersionedRecord<unknown>
        const sealed = await sealVersion(key, "show", recordId, wrongFormat)
        await expect(openVersion(key, "show", recordId, sealed)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("fails when the stamp id inside does not recompute", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const wrongId = { ...v, stamp: { ...v.stamp, id: "f".repeat(32) } }
        const sealed = await sealVersion(key, "show", recordId, wrongId)
        await expect(openVersion(key, "show", recordId, sealed)).rejects.toBeInstanceOf(EnvelopeError)
    })

    it("the sealed text is only ciphertext", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const sealed = await sealVersion(key, "show", recordId, v)
        for (const secret of ["Lantern", "lantern on the hill", recordId, device]) {
            expect(sealed).not.toContain(secret)
        }
        const parsed = JSON.parse(sealed) as Record<string, unknown>
        expect(Object.keys(parsed).sort()).toEqual(["alg", "ct", "ctx", "ejs", "kid", "n"])
    })

    it("deleted versions round-trip", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, ["p1"], device, 2, true)
        expect(v.deleted).toBe(true)
        const sealed = await sealVersion(key, "show", recordId, v)
        const opened = await openVersion<typeof data>(key, "show", recordId, sealed)
        expect(opened.deleted).toBe(true)
        expect(opened.data).toEqual(data)
        expect(opened.stamp.id).toBe(v.stamp.id)
    })
})

describe("version file names", () => {
    it("versionFileName round-trips through parseVersionFileName", async () => {
        const key = await newKey()
        const v = await makeVersion(key, "show", recordId, data, [], device, 1)
        const name = await versionFileName(key, "show", recordId, v.stamp.id)
        const parsed = parseVersionFileName(name)
        expect(parsed).not.toBeNull()
        expect(parsed?.kind).toBe("show")
        expect(parsed?.versionId).toBe(v.stamp.id)
        expect(parsed?.tag).toBe(await recordTag(key, "show", recordId))
    })

    it("parseVersionFileName returns null for a single-record name or a path", () => {
        expect(parseVersionFileName("show-" + "a".repeat(32) + ".ejs")).toBeNull()
        expect(parseVersionFileName("../x.ejs")).toBeNull()
    })
})

describe("canonicalJson", () => {
    it("sorts object keys recursively and keeps array order", () => {
        const a = { b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } }
        const b = { a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 }
        expect(canonicalJson(a)).toBe(canonicalJson(b))
        expect(canonicalJson(a)).toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}')
        expect(canonicalJson([2, 1])).toBe("[2,1]")
        expect(canonicalJson({ a: null, b: [null] })).toBe('{"a":null,"b":[null]}')
    })
})
