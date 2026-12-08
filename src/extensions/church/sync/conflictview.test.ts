import { describe, expect, it } from "vitest"
import type { ChurchService, ServiceItem, SongPart } from "../service/model"
import { mergeServices } from "./merge"
import { applyPicks, conflictRows } from "./conflictview"

const BASE_PARTS: SongPart[] = [
    { id: "v1", label: "verse", text: "Little lantern on the hill" },
    { id: "c", label: "chorus", text: "Little lantern, light the way" }
]

function lantern(parts: SongPart[]): ServiceItem {
    return { id: "song-lantern", type: "song", name: "Little lantern", parts, arrangement: parts.map((p) => p.id) }
}

function announcement(text: string): ServiceItem {
    return { id: "welcome", type: "announcement", name: "Welcome", slides: [{ id: "w", text }] }
}

function service(items: ServiceItem[]): ChurchService {
    return { id: "sunday-2026-12-13", name: "Sunday service", date: "2026-12-13", advertisedTime: "10:30:00", startTime: "10:27:00", timingMode: "A", countdownDurationSeconds: 300, sections: [{ id: "main", kind: "service", name: "Service", items }] }
}

describe("conflictRows", () => {
    it("shows an item conflict as mine and theirs text", () => {
        const result = mergeServices(service([announcement("Welcome")]), service([announcement("Welcome from home")]), service([announcement("Welcome from the office")]))
        const rows = conflictRows(result)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ itemId: "welcome", kind: "item", title: "Welcome", mineText: "Welcome from home", theirsText: "Welcome from the office" })
    })

    it("shows a song conflict with one row per part, marking the part both sides changed", () => {
        const base = lantern(BASE_PARTS)
        const mine = lantern([BASE_PARTS[0], { id: "c", label: "chorus", text: "Light the lantern, light the way" }])
        const theirs = lantern([
            { id: "v1", label: "verse", text: "Little lantern on the hill tonight" },
            { id: "c", label: "chorus", text: "Little lantern, light our way" }
        ])
        const rows = conflictRows(mergeServices(service([base]), service([mine]), service([theirs])))
        expect(rows).toHaveLength(1)
        expect(rows[0].kind).toBe("song")
        expect(rows[0].parts?.map((p) => [p.partId, p.needsPick])).toEqual([
            ["v1", false],
            ["c", true]
        ])
        expect(rows[0].parts?.[1].mineText).toBe("Light the lantern, light the way")
        expect(rows[0].parts?.[1].theirsText).toBe("Little lantern, light our way")
    })
})

describe("applyPicks", () => {
    it("settles picked conflicts and leaves unpicked ones as conflicts", () => {
        const result = mergeServices(service([announcement("Welcome")]), service([announcement("Welcome from home")]), service([announcement("Welcome from the office")]))
        expect(applyPicks(result, {}).conflicts).toHaveLength(1)
        const settled = applyPicks(result, { welcome: "theirs" })
        expect(settled.conflicts).toEqual([])
        expect(settled.merged.sections[0].items[0].slides?.[0]?.text).toBe("Welcome from the office")
    })

    it("applies per-part picks for a song (John: pick each part's version)", () => {
        const base = lantern(BASE_PARTS)
        const mine = lantern([BASE_PARTS[0], { id: "c", label: "chorus", text: "Light the lantern, light the way" }])
        const theirs = lantern([
            { id: "v1", label: "verse", text: "Little lantern on the hill tonight" },
            { id: "c", label: "chorus", text: "Little lantern, light our way" }
        ])
        const result = mergeServices(service([base]), service([mine]), service([theirs]))
        const settled = applyPicks(result, { "song-lantern": { parts: { c: "mine" } } })
        expect(settled.conflicts).toEqual([])
        expect(settled.merged.sections[0].items[0].parts?.map((p) => p.text)).toEqual(["Little lantern on the hill tonight", "Light the lantern, light the way"])
    })

    it("keeps a conflict when the pick does not fit it", () => {
        const result = mergeServices(service([announcement("Welcome")]), service([announcement("Welcome from home")]), service([announcement("Welcome from the office")]))
        const bad = applyPicks({ ...result, conflicts: result.conflicts.map((c) => ({ ...c, itemId: "section:" + c.itemId })) }, { "section:welcome": { parts: {} } })
        expect(bad.conflicts).toHaveLength(1)
    })
})
