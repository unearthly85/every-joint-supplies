import { describe, expect, it } from "vitest"
import { newKey } from "../crypto/envelope"
import { memoryFolder } from "../crypto/vault"
import type { ChurchService, ServiceItem } from "../service/model"
import { resolveConflict } from "./merge"
import { recordHeads, storeVersion } from "./replica"
import { commitResolution, reconcileService } from "./reconcile"
import { makeVersion } from "./versions"

const recordId = "sunday-2026-12-13"

function announcement(id: string, text: string): ServiceItem {
    return { id, type: "announcement", name: id, slides: [{ id: id + "-slide", text }] }
}

function service(items: ServiceItem[]): ChurchService {
    return { id: recordId, name: "Sunday service", date: "2026-12-13", advertisedTime: "10:30:00", startTime: "10:27:00", timingMode: "A", countdownDurationSeconds: 300, sections: [{ id: "main", kind: "service", name: "Service", items }] }
}

function itemText(s: ChurchService, id: string): string | undefined {
    for (const section of s.sections) for (const item of section.items) if (item.id === id) return item.slides?.[0]?.text
    return undefined
}

describe("reconcileService", () => {
    it("reports none for an empty replica and one for a single head", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        expect(await reconcileService(folder, key, recordId)).toEqual({ status: "none" })
        const v1 = await makeVersion(key, "order", recordId, service([announcement("welcome", "Welcome")]), [], "office-pc", 1)
        await storeVersion(folder, key, "order", recordId, v1)
        const outcome = await reconcileService(folder, key, recordId)
        expect(outcome.status).toBe("one")
    })

    it("merges two heads that changed different items, with no conflict, and commitResolution leaves one head", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const base = await makeVersion(key, "order", recordId, service([announcement("welcome", "Welcome"), announcement("closing", "Go in peace")]), [], "office-pc", 1)
        const mine = await makeVersion(key, "order", recordId, service([announcement("welcome", "Welcome, good morning"), announcement("closing", "Go in peace")]), [base.stamp.id], "home-laptop", 1)
        const theirs = await makeVersion(key, "order", recordId, service([announcement("welcome", "Welcome"), announcement("closing", "Go in peace, everyone")]), [base.stamp.id], "booth-pc", 1)
        for (const v of [base, mine, theirs]) await storeVersion(folder, key, "order", recordId, v)
        const outcome = await reconcileService(folder, key, recordId)
        expect(outcome.status).toBe("merged")
        if (outcome.status !== "merged") return
        expect(outcome.base?.stamp.id).toBe(base.stamp.id)
        expect(outcome.result.conflicts).toEqual([])
        expect(itemText(outcome.result.merged, "welcome")).toBe("Welcome, good morning")
        expect(itemText(outcome.result.merged, "closing")).toBe("Go in peace, everyone")
        const id = await commitResolution(folder, key, recordId, outcome.result.merged, outcome.parents, "home-laptop", 2)
        const after = await reconcileService(folder, key, recordId)
        expect(after.status).toBe("one")
        if (after.status === "one") expect(after.head.stamp.id).toBe(id)
    })

    it("lists a conflict when both heads changed the same item, and the settled pick becomes the one head", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const base = await makeVersion(key, "order", recordId, service([announcement("welcome", "Welcome")]), [], "office-pc", 1)
        const a = await makeVersion(key, "order", recordId, service([announcement("welcome", "Welcome from home")]), [base.stamp.id], "home-laptop", 1)
        const b = await makeVersion(key, "order", recordId, service([announcement("welcome", "Welcome from the office")]), [base.stamp.id], "office-pc", 2)
        for (const v of [base, a, b]) await storeVersion(folder, key, "order", recordId, v)
        const outcome = await reconcileService(folder, key, recordId)
        if (outcome.status !== "merged") throw new Error("expected merged")
        expect(outcome.result.conflicts.map((c) => c.itemId)).toEqual(["welcome"])
        const settled = resolveConflict(outcome.result, "welcome", "theirs")
        expect(settled.conflicts).toEqual([])
        await commitResolution(folder, key, recordId, settled.merged, outcome.parents, "office-pc", 3)
        expect((await recordHeads(folder, key, "order", recordId)).heads).toHaveLength(1)
    })

    it("picks the same mine and theirs on every PC, and uses no base when the heads share no ancestor", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        const a = await makeVersion(key, "order", recordId, service([announcement("welcome", "A")]), [], "zeta-pc", 1)
        const b = await makeVersion(key, "order", recordId, service([announcement("welcome", "B")]), [], "alpha-pc", 1)
        await storeVersion(folder, key, "order", recordId, a)
        await storeVersion(folder, key, "order", recordId, b)
        const outcome = await reconcileService(folder, key, recordId)
        if (outcome.status !== "merged") throw new Error("expected merged")
        expect(outcome.mine.stamp.device).toBe("alpha-pc")
        expect(outcome.theirs.stamp.device).toBe("zeta-pc")
        expect(outcome.base).toBeNull()
    })

    it("reports too-many-heads for three heads", async () => {
        const key = await newKey()
        const folder = memoryFolder()
        for (const d of ["a", "b", "c"]) await storeVersion(folder, key, "order", recordId, await makeVersion(key, "order", recordId, service([announcement("welcome", d)]), [], d, 1))
        expect(await reconcileService(folder, key, recordId)).toEqual({ status: "too-many-heads", count: 3 })
    })
})
