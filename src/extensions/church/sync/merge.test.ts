import { describe, expect, it } from "vitest"
import type { ChurchService, ServiceItem, ServiceSection, SongPart } from "../service/model"
import { applySongPartChoices, mergeRecord, mergeServices, resolveConflict, songPartChoices, type MergeResult } from "./merge"

function service(items: ServiceItem[], overrides: Partial<ChurchService> = {}): ChurchService {
    return {
        id: "sunday-2026-12-13",
        name: "Sunday service",
        date: "2026-12-13",
        advertisedTime: "10:30:00",
        startTime: "10:27:00",
        timingMode: "A",
        countdownDurationSeconds: 300,
        sections: [{ id: "main", kind: "service", name: "Service", items }],
        ...overrides
    }
}

function announcement(id: string, name: string, text: string): ServiceItem {
    return { id, type: "announcement", name, slides: [{ id: id + "-slide", text }] }
}

function sermon(text: string): ServiceItem {
    return { id: "sermon", type: "sermon", name: "Sermon", slides: [{ id: "sermon-slide", text }] }
}

const BASE_PARTS: SongPart[] = [
    { id: "v1", label: "verse", text: "Little lantern on the hill" },
    { id: "c", label: "chorus", text: "Little lantern, light the way" },
    { id: "v2", label: "verse", text: "Little lantern in the night" }
]
const BASE_ARRANGEMENT = ["v1", "c", "v2"]

function lantern(parts: SongPart[] = BASE_PARTS, arrangement: string[] = BASE_ARRANGEMENT): ServiceItem {
    return { id: "song-lantern", type: "song", name: "Little lantern", parts, arrangement }
}

function sectionOf(id: string, items: ServiceItem[]): ServiceSection {
    return { id, kind: "custom", name: id, items }
}

function withSections(sections: ServiceSection[]): ChurchService {
    return { ...service([]), sections }
}

function sectionIds(merged: ChurchService): string[] {
    return merged.sections.map((section) => section.id)
}

function baseService(): ChurchService {
    return service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")])
}

function itemIn(merged: ChurchService, itemId: string): ServiceItem | undefined {
    return merged.sections.flatMap((section) => section.items).find((item) => item.id === itemId)
}

function slideText(item: ServiceItem | undefined): string {
    return item?.slides?.[0]?.text ?? ""
}

function partText(item: ServiceItem | undefined, partId: string): string {
    return item?.parts?.find((part) => part.id === partId)?.text ?? ""
}

function editedLantern(edits: Record<string, string>): ServiceItem {
    return lantern(BASE_PARTS.map((part) => (edits[part.id] ? { ...part, text: edits[part.id] } : part)))
}

describe("mergeServices", () => {
    it("takes both sides' edits when they changed different items", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome, good morning"), lantern(), sermon("Grace and peace")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace be with you all")])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(slideText(itemIn(result.merged, "welcome"))).toBe("Welcome, good morning")
        expect(slideText(itemIn(result.merged, "sermon"))).toBe("Grace and peace be with you all")
        expect(result.merged.sections[0].items.map((item) => item.id)).toEqual(["welcome", "song-lantern", "sermon"])
    })

    it("lists one conflict when both sides changed the same item differently", () => {
        const base = baseService()
        const mineItem = editedLantern({ v1: "Little lantern on the hill, shining bright" })
        const theirsItem = editedLantern({ v1: "Little lantern on the hill, glowing white" })
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), mineItem, sermon("Grace and peace")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), theirsItem, sermon("Grace and peace")])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toHaveLength(1)
        const conflict = result.conflicts[0]
        expect(conflict.itemId).toBe("song-lantern")
        expect(conflict.sectionId).toBe("main")
        expect(conflict.base).toEqual(lantern())
        expect(conflict.mine).toEqual(mineItem)
        expect(conflict.theirs).toEqual(theirsItem)
        expect(partText(itemIn(result.merged, "song-lantern"), "v1")).toBe("Little lantern on the hill, shining bright")
    })

    it("resolveConflict with theirs puts theirs in and removes the conflict", () => {
        const base = baseService()
        const theirsItem = editedLantern({ c: "Little lantern, light our way" })
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), editedLantern({ c: "Little lantern, light the way home" }), sermon("Grace and peace")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), theirsItem, sermon("Grace and peace")])
        const result = mergeServices(base, mine, theirs)
        const resolved = resolveConflict(result, "song-lantern", "theirs")
        expect(resolved.conflicts).toEqual([])
        expect(partText(itemIn(resolved.merged, "song-lantern"), "c")).toBe("Little lantern, light our way")
    })

    it("resolveConflict with a custom merged item uses it as given", () => {
        const base = baseService()
        const mineItem = editedLantern({ v1: "Little lantern on the hill, shining bright" })
        const theirsItem = editedLantern({ v1: "Little lantern on the hill, glowing white" })
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), mineItem, sermon("Grace and peace")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), theirsItem, sermon("Grace and peace")])
        const result = mergeServices(base, mine, theirs)
        const custom: ServiceItem = { ...mineItem, name: "Little lantern (fixed)", arrangement: ["c", "v1", "v2"] }
        const resolved = resolveConflict(result, "song-lantern", { merged: custom })
        expect(resolved.conflicts).toEqual([])
        expect(itemIn(resolved.merged, "song-lantern")).toEqual(custom)
    })

    it("has no conflict when both sides made the same change", () => {
        const base = baseService()
        const both = service([announcement("welcome", "Welcome", "Welcome, good morning"), lantern(), sermon("Grace and peace")])
        const result = mergeServices(base, both, service([announcement("welcome", "Welcome", "Welcome, good morning"), lantern(), sermon("Grace and peace")]))
        expect(result.conflicts).toEqual([])
        expect(slideText(itemIn(result.merged, "welcome"))).toBe("Welcome, good morning")
    })

    it("deletes an item one side removed and the other left alone", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern()])
        const result = mergeServices(base, mine, baseService())
        expect(result.conflicts).toEqual([])
        expect(itemIn(result.merged, "sermon")).toBeUndefined()
    })

    it("deletes an item theirs removed and mine left alone", () => {
        const base = baseService()
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern()])
        const result = mergeServices(base, baseService(), theirs)
        expect(result.conflicts).toEqual([])
        expect(itemIn(result.merged, "sermon")).toBeUndefined()
    })

    it("makes a conflict with the deleting side null when one deletes and the other edits", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern()])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace be sung")])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toHaveLength(1)
        expect(result.conflicts[0].itemId).toBe("sermon")
        expect(result.conflicts[0].mine).toBeNull()
        expect(result.conflicts[0].theirs).toEqual(sermon("Grace and peace be sung"))
        expect(result.conflicts[0].base).toEqual(sermon("Grace and peace"))
        const resolved = resolveConflict(result, "sermon", "theirs")
        expect(slideText(itemIn(resolved.merged, "sermon"))).toBe("Grace and peace be sung")
    })

    it("keeps items added on both sides", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace"), announcement("ann-mine", "Parking", "Parking is full")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace"), announcement("ann-theirs", "Coffee", "Coffee is after the service")])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(itemIn(result.merged, "ann-mine")).toEqual(announcement("ann-mine", "Parking", "Parking is full"))
        expect(itemIn(result.merged, "ann-theirs")).toEqual(announcement("ann-theirs", "Coffee", "Coffee is after the service"))
        expect(result.merged.sections[0].items.map((item) => item.id)).toEqual(["welcome", "song-lantern", "sermon", "ann-mine", "ann-theirs"])
    })

    it("appends an item only theirs added to the end of the same section", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace"), announcement("ann-theirs", "Coffee", "Coffee is after the service")])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(result.merged.sections[0].items.map((item) => item.id)).toEqual(["welcome", "song-lantern", "sermon", "ann-theirs"])
    })

    it("conflicts on a service-level field changed on both sides differently", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { startTime: "10:15:00" })
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { startTime: "10:20:00" })
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toHaveLength(1)
        expect(result.conflicts[0].itemId).toBe("service:startTime")
        expect(result.merged.startTime).toBe("10:15:00")
        const resolved = resolveConflict(result, "service:startTime", "theirs")
        expect(resolved.conflicts).toEqual([])
        expect(resolved.merged.startTime).toBe("10:20:00")
    })

    it("takes a service-level field one side changed and keeps the other side's", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { name: "Sunday of the lantern" })
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { advertisedTime: "10:45:00" })
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(result.merged.name).toBe("Sunday of the lantern")
        expect(result.merged.advertisedTime).toBe("10:45:00")
    })

    it("conflicts when there is no common ancestor and both sides differ", () => {
        const mine = service([announcement("welcome", "Welcome", "Welcome, good morning")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome, grace and peace")])
        const result = mergeServices(null, mine, theirs)
        expect(result.conflicts).toHaveLength(1)
        expect(result.conflicts[0].itemId).toBe("welcome")
        expect(result.conflicts[0].base).toBeNull()
    })

    it("takes identical sides without conflict when there is no common ancestor", () => {
        const both = service([announcement("welcome", "Welcome", "Welcome slides")])
        const result = mergeServices(null, both, service([announcement("welcome", "Welcome", "Welcome slides")]))
        expect(result.conflicts).toEqual([])
        expect(slideText(itemIn(result.merged, "welcome"))).toBe("Welcome slides")
    })

    it("throws when resolving an id that is not a conflict", () => {
        const result = mergeServices(baseService(), baseService(), baseService())
        expect(() => resolveConflict(result, "nothing", "mine")).toThrow()
    })
})

describe("mergeRecord", () => {
    it("takes theirs when mine equals base", () => {
        const base = { title: "Lantern", lines: 3 }
        expect(mergeRecord(base, base, { title: "Lantern", lines: 4 })).toEqual({ value: { title: "Lantern", lines: 4 }, conflict: false })
    })

    it("takes mine when theirs equals base", () => {
        const base = { title: "Lantern", lines: 3 }
        expect(mergeRecord(base, { title: "Lantern", lines: 5 }, base)).toEqual({ value: { title: "Lantern", lines: 5 }, conflict: false })
    })

    it("takes the shared change when both sides made it", () => {
        const base = { title: "Lantern", lines: 3 }
        const both = { title: "Lantern", lines: 4 }
        expect(mergeRecord(base, both, both)).toEqual({ value: both, conflict: false })
    })

    it("ignores key order (canonical JSON equality)", () => {
        const base = { title: "Lantern", lines: 3 }
        expect(mergeRecord(base, { lines: 3, title: "Lantern" }, { title: "Lantern", lines: 4 })).toEqual({ value: { title: "Lantern", lines: 4 }, conflict: false })
    })

    it("keeps mine and reports a conflict when all three differ", () => {
        const mine = { title: "Lantern", lines: 4 }
        expect(mergeRecord({ title: "Lantern", lines: 3 }, mine, { title: "Lantern", lines: 5 })).toEqual({ value: mine, conflict: true })
    })

    it("conflicts without a base when both sides differ, and not when they agree", () => {
        expect(mergeRecord(null, { title: "A" }, { title: "B" })).toEqual({ value: { title: "A" }, conflict: true })
        expect(mergeRecord(null, { title: "A" }, { title: "A" })).toEqual({ value: { title: "A" }, conflict: false })
    })
})

describe("songPartChoices", () => {
    it("decides each part when one side edits v1 and the other edits v2", () => {
        const mine = editedLantern({ v1: "Little lantern on the hill tonight" })
        const theirs = editedLantern({ v2: "Little lantern in the dark" })
        const choices = songPartChoices(lantern(), mine, theirs)
        expect(choices.map((choice) => choice.partId)).toEqual(["v1", "c", "v2"])
        expect(choices[0].auto).toBe("mine")
        expect(choices[1].auto).toBe("same")
        expect(choices[2].auto).toBe("theirs")
    })

    it("leaves a part null when both sides changed it differently", () => {
        const mine = editedLantern({ c: "Light the lantern, light the way" })
        const theirs = editedLantern({ c: "Little lantern, light our way" })
        const choices = songPartChoices(lantern(), mine, theirs)
        const chorus = choices.find((choice) => choice.partId === "c")
        expect(chorus?.auto).toBeNull()
        expect(chorus?.mine?.text).toBe("Light the lantern, light the way")
        expect(chorus?.theirs?.text).toBe("Little lantern, light our way")
        expect(chorus?.base?.text).toBe("Little lantern, light the way")
    })

    it("lists a part added on one side only as added by that side", () => {
        const bridge: SongPart = { id: "bridge", label: "bridge", text: "Little lantern, over the dale" }
        const theirs = lantern([...BASE_PARTS, bridge])
        const choices = songPartChoices(lantern(), lantern(), theirs)
        expect(choices.map((choice) => choice.partId)).toEqual(["v1", "c", "v2", "bridge"])
        expect(choices[3].auto).toBe("theirs")
        const mineAdds = lantern([...BASE_PARTS, { id: "tag", label: "tag", text: "Amen, amen" }])
        const added = songPartChoices(lantern(), mineAdds, lantern()).find((choice) => choice.partId === "tag")
        expect(added?.auto).toBe("mine")
    })

    it("adds an arrangement choice when both sides changed it differently from base", () => {
        const mine = lantern(BASE_PARTS, ["v1", "c", "v1", "c", "v2"])
        const theirs = lantern(BASE_PARTS, ["c", "v1", "v2"])
        const choices = songPartChoices(lantern(), mine, theirs)
        const arrangement = choices.find((choice) => choice.partId === "arrangement")
        expect(arrangement?.auto).toBeNull()
        expect(arrangement?.arrangements).toEqual({ base: BASE_ARRANGEMENT, mine: ["v1", "c", "v1", "c", "v2"], theirs: ["c", "v1", "v2"] })
    })

    it("does not add an arrangement choice when one side left it alone", () => {
        const theirs = lantern(BASE_PARTS, ["c", "v1", "v2"])
        const choices = songPartChoices(lantern(), lantern(), theirs)
        expect(choices.some((choice) => choice.partId === "arrangement")).toBe(false)
    })
})

describe("applySongPartChoices", () => {
    it("keeps both edits with no pick needed when the sides edited different parts", () => {
        const base = lantern()
        const mine = editedLantern({ v1: "Little lantern on the hill tonight" })
        const theirs = editedLantern({ v2: "Little lantern in the dark" })
        const merged = applySongPartChoices(mine, theirs, {}, base)
        expect(partText(merged, "v1")).toBe("Little lantern on the hill tonight")
        expect(partText(merged, "c")).toBe("Little lantern, light the way")
        expect(partText(merged, "v2")).toBe("Little lantern in the dark")
        expect(merged.arrangement).toEqual(BASE_ARRANGEMENT)
    })

    it("takes the picked side for a part both sides changed differently", () => {
        const base = lantern()
        const mine = editedLantern({ c: "Light the lantern, light the way" })
        const theirs = editedLantern({ c: "Little lantern, light our way" })
        expect(partText(applySongPartChoices(mine, theirs, { c: "theirs" }, base), "c")).toBe("Little lantern, light our way")
        expect(partText(applySongPartChoices(mine, theirs, {}, base), "c")).toBe("Light the lantern, light the way")
    })

    it("adds a part only one side has", () => {
        const base = lantern()
        const bridge: SongPart = { id: "bridge", label: "bridge", text: "Little lantern, over the dale" }
        const theirs = lantern([...BASE_PARTS, bridge])
        const merged = applySongPartChoices(lantern(), theirs, {}, base)
        expect(merged.parts?.map((part) => part.id)).toEqual(["v1", "c", "v2", "bridge"])
        expect(partText(applySongPartChoices(theirs, lantern(), {}, base), "bridge")).toBe("Little lantern, over the dale")
    })

    it("takes the picked arrangement", () => {
        const base = lantern()
        const mine = lantern(BASE_PARTS, ["v1", "c", "v1", "c", "v2"])
        const theirs = lantern(BASE_PARTS, ["c", "v1", "v2"])
        expect(applySongPartChoices(mine, theirs, { arrangement: "theirs" }, base).arrangement).toEqual(["c", "v1", "v2"])
        expect(applySongPartChoices(mine, theirs, { arrangement: "mine" }, base).arrangement).toEqual(["v1", "c", "v1", "c", "v2"])
    })

    it("works without a base by falling back to picks", () => {
        const mine = editedLantern({ v1: "Little lantern on the hill tonight" })
        const theirs = editedLantern({ v1: "Little lantern on the hill at dawn" })
        expect(partText(applySongPartChoices(mine, theirs, {}), "v1")).toBe("Little lantern on the hill tonight")
        expect(partText(applySongPartChoices(mine, theirs, { v1: "theirs" }), "v1")).toBe("Little lantern on the hill at dawn")
        expect(partText(applySongPartChoices(mine, theirs, {}), "c")).toBe("Little lantern, light the way")
    })

    it("drops a part and the arrangement when the three-way rule chooses the side that deleted them", () => {
        const base = lantern([BASE_PARTS[0]], ["v1"])
        const mine = lantern([BASE_PARTS[0]], ["v1"])
        const theirs: ServiceItem = { id: "song-lantern", type: "song", name: "Little lantern", parts: [] }
        const merged = applySongPartChoices(mine, theirs, {}, base)
        expect(merged.parts).toBeUndefined()
        expect(merged.arrangement).toBeUndefined()
    })
})

describe("resolveConflict with song parts", () => {
    it("applies per-part picks through applySongPartChoices", () => {
        const base = baseService()
        const mineItem = editedLantern({ v1: "Little lantern on the hill tonight", c: "Light the lantern, light the way" })
        const theirsItem = editedLantern({ v2: "Little lantern in the dark", c: "Little lantern, light our way" })
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), mineItem, sermon("Grace and peace")])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), theirsItem, sermon("Grace and peace")])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toHaveLength(1)
        const resolved = resolveConflict(result, "song-lantern", { parts: { v1: "mine", v2: "theirs", c: "theirs" } })
        expect(resolved.conflicts).toEqual([])
        const item = itemIn(resolved.merged, "song-lantern")
        expect(partText(item, "v1")).toBe("Little lantern on the hill tonight")
        expect(partText(item, "v2")).toBe("Little lantern in the dark")
        expect(partText(item, "c")).toBe("Little lantern, light our way")
    })

    it("throws for a parts choice when one side deleted the item", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern()])
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace be sung")])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toHaveLength(1)
        expect(result.conflicts[0].itemId).toBe("sermon")
        expect(() => resolveConflict(result, "sermon", { parts: {} })).toThrow()
    })

    it("throws for a service field conflict resolved with an item", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { startTime: "10:15:00" })
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { startTime: "10:20:00" })
        const result = mergeServices(base, mine, theirs)
        expect(() => resolveConflict(result, "service:startTime", { merged: lantern() })).toThrow()
    })

    it("throws when a hand-made service conflict carries no values", () => {
        const result: MergeResult = {
            merged: baseService(),
            conflicts: [{ itemId: "service:name", sectionId: "", base: null, mine: null, theirs: null }]
        }
        expect(() => resolveConflict(result, "service:name", "theirs")).toThrow()
    })

    it("appends a resolved item to the last section when its section is unknown", () => {
        const result: MergeResult = {
            merged: service([announcement("welcome", "Welcome", "Welcome slides")]),
            conflicts: [{ itemId: "sermon", sectionId: "gone", base: null, mine: null, theirs: sermon("Grace and peace") }]
        }
        const resolved = resolveConflict(result, "sermon", "theirs")
        expect(resolved.conflicts).toEqual([])
        expect(resolved.merged.sections[0].items.map((item) => item.id)).toEqual(["welcome", "sermon"])
    })

    it("keeps mine when resolving a service field conflict with mine", () => {
        const base = baseService()
        const mine = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { startTime: "10:15:00" })
        const theirs = service([announcement("welcome", "Welcome", "Welcome slides"), lantern(), sermon("Grace and peace")], { startTime: "10:20:00" })
        const result = mergeServices(base, mine, theirs)
        const resolved = resolveConflict(result, "service:startTime", "mine")
        expect(resolved.conflicts).toEqual([])
        expect(resolved.merged.startTime).toBe("10:15:00")
    })
})

describe("mergeServices: sections only theirs has (n3x1)", () => {
    const welcome = announcement("welcome", "Welcome", "Welcome slides")
    const closing = announcement("benediction", "Benediction", "Go in peace")

    it("adds a new section after the section before it in theirs, with its items and no conflict", () => {
        const base = withSections([sectionOf("main", [welcome]), sectionOf("closing", [closing])])
        const mine = withSections([sectionOf("main", [announcement("welcome", "Welcome", "Welcome, good morning")]), sectionOf("closing", [closing])])
        const theirs = withSections([sectionOf("main", [welcome]), sectionOf("prayer", [announcement("prayer-1", "Opening prayer", "Let us pray"), announcement("prayer-2", "Closing prayer", "Amen")]), sectionOf("closing", [closing])])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(sectionIds(result.merged)).toEqual(["main", "prayer", "closing"])
        expect(result.merged.sections[1].items.map((item) => item.id)).toEqual(["prayer-1", "prayer-2"])
        expect(slideText(itemIn(result.merged, "welcome"))).toBe("Welcome, good morning")
    })

    it("puts a theirs-only section at the end when nothing before it in theirs is in the result", () => {
        const base = withSections([sectionOf("main", [welcome])])
        const mine = withSections([sectionOf("main", [welcome])])
        const theirs = withSections([sectionOf("extra", [announcement("extra-1", "Extra", "Extra slide")]), sectionOf("main", [welcome])])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(sectionIds(result.merged)).toEqual(["main", "extra"])
    })

    it("adds a theirs-only section when there is no common ancestor", () => {
        const mine = withSections([sectionOf("main", [welcome])])
        const theirs = withSections([sectionOf("main", [welcome]), sectionOf("extra", [announcement("extra-1", "Extra", "Extra slide")])])
        const result = mergeServices(null, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(sectionIds(result.merged)).toEqual(["main", "extra"])
    })

    it("does not add a section that mine deleted and theirs left alone", () => {
        const base = withSections([sectionOf("main", [welcome]), sectionOf("closing", [closing])])
        const mine = withSections([sectionOf("main", [welcome])])
        const theirs = withSections([sectionOf("main", [welcome]), sectionOf("closing", [closing])])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(sectionIds(result.merged)).toEqual(["main"])
    })
})

describe("mergeServices: a section mine deleted but theirs changed (n3x2)", () => {
    const welcome = announcement("welcome", "Welcome", "Welcome slides")
    const closing = announcement("benediction", "Benediction", "Go in peace")
    const offering = announcement("offering", "Offering", "Thank you for giving")
    const base = withSections([sectionOf("main", [welcome]), sectionOf("closing", [closing])])
    const mine = withSections([sectionOf("main", [welcome])])
    const theirs = withSections([sectionOf("main", [welcome]), sectionOf("closing", [closing, offering])])

    it("keeps the section with theirs' new item and lists a section conflict", () => {
        const result = mergeServices(base, mine, theirs)
        expect(sectionIds(result.merged)).toEqual(["main", "closing"])
        expect(result.merged.sections[1].items.map((item) => item.id)).toEqual(["benediction", "offering"])
        expect(result.conflicts).toHaveLength(1)
        expect(result.conflicts[0].itemId).toBe("section:closing")
        expect(result.conflicts[0].kind).toBe("section")
        expect(result.conflicts[0].sections?.mine).toBeNull()
    })

    it("resolves a section conflict to mine (stays deleted) or theirs (kept)", () => {
        const result = mergeServices(base, mine, theirs)
        const keepMine = resolveConflict(result, "section:closing", "mine")
        expect(sectionIds(keepMine.merged)).toEqual(["main"])
        expect(keepMine.conflicts).toEqual([])
        const keepTheirs = resolveConflict(result, "section:closing", "theirs")
        expect(sectionIds(keepTheirs.merged)).toEqual(["main", "closing"])
        expect(keepTheirs.conflicts).toEqual([])
        expect(() => resolveConflict(result, "section:closing", { merged: welcome })).toThrow("A section conflict resolves to mine or theirs")
    })

    it("keeps the section deleted, with no conflict, when theirs left it alone", () => {
        const untouched = withSections([sectionOf("main", [welcome]), sectionOf("closing", [closing])])
        const result = mergeServices(base, mine, untouched)
        expect(sectionIds(result.merged)).toEqual(["main"])
        expect(result.conflicts).toEqual([])
    })

    it("keeps the section when theirs only renamed it", () => {
        const renamed = withSections([sectionOf("main", [welcome]), { ...sectionOf("closing", [closing]), name: "Closing words" }])
        const result = mergeServices(base, mine, renamed)
        expect(result.conflicts.map((c) => c.itemId)).toEqual(["section:closing"])
        expect(result.merged.sections[1].name).toBe("Closing words")
    })
})

describe("mergeServices: items moved between sections (n3x3)", () => {
    const welcome = announcement("welcome", "Welcome", "Welcome slides")
    const benediction = announcement("benediction", "Benediction", "Go in peace")
    const base = withSections([sectionOf("main", [welcome, sermon("Grace and peace")]), sectionOf("closing", [benediction]), sectionOf("extra", [])])

    function holders(merged: ChurchService, itemId: string): string[] {
        return merged.sections.filter((section) => section.items.some((item) => item.id === itemId)).map((section) => section.id)
    }

    it("takes a move only theirs made, keeps mine's edit elsewhere, and does not duplicate the item", () => {
        const mine = withSections([sectionOf("main", [announcement("welcome", "Welcome", "Welcome, good morning"), sermon("Grace and peace")]), sectionOf("closing", [benediction]), sectionOf("extra", [])])
        const theirs = withSections([sectionOf("main", [welcome]), sectionOf("closing", [benediction, sermon("Grace and peace")]), sectionOf("extra", [])])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(holders(result.merged, "sermon")).toEqual(["closing"])
        expect(slideText(itemIn(result.merged, "welcome"))).toBe("Welcome, good morning")
    })

    it("takes a move only mine made together with theirs' edit of the same item", () => {
        const mine = withSections([sectionOf("main", [welcome]), sectionOf("closing", [benediction, sermon("Grace and peace")]), sectionOf("extra", [])])
        const theirs = withSections([sectionOf("main", [welcome, sermon("Grace and peace be with you all")]), sectionOf("closing", [benediction]), sectionOf("extra", [])])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts).toEqual([])
        expect(holders(result.merged, "sermon")).toEqual(["closing"])
        expect(slideText(itemIn(result.merged, "sermon"))).toBe("Grace and peace be with you all")
    })

    it("lists a move conflict when both sides moved the item to different sections, and resolves it", () => {
        const mine = withSections([sectionOf("main", [welcome]), sectionOf("closing", [benediction, sermon("Grace and peace")]), sectionOf("extra", [])])
        const theirs = withSections([sectionOf("main", [welcome]), sectionOf("closing", [benediction]), sectionOf("extra", [sermon("Grace and peace")])])
        const result = mergeServices(base, mine, theirs)
        expect(result.conflicts.map((c) => c.itemId)).toEqual(["move:sermon"])
        expect(result.conflicts[0].kind).toBe("move")
        expect(result.conflicts[0].move).toEqual({ base: "main", mine: "closing", theirs: "extra" })
        expect(holders(result.merged, "sermon")).toEqual(["closing"])
        const keepTheirs = resolveConflict(result, "move:sermon", "theirs")
        expect(holders(keepTheirs.merged, "sermon")).toEqual(["extra"])
        expect(keepTheirs.conflicts).toEqual([])
        const keepMine = resolveConflict(result, "move:sermon", "mine")
        expect(holders(keepMine.merged, "sermon")).toEqual(["closing"])
        expect(() => resolveConflict(result, "move:sermon", { merged: sermon("x") })).toThrow("A move conflict resolves to mine or theirs")
    })
})
