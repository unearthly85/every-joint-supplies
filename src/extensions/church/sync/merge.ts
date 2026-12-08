import type { ChurchService, ServiceItem, ServiceSection, SongPart } from "../service/model"
import { canonicalJson } from "./versions"

/**
 * One item both sides changed differently, or one side deleted while the
 * other edited. A null on a side means that side deleted the item.
 */
export interface ItemConflict {
    itemId: string
    sectionId: string
    base: ServiceItem | null
    mine: ServiceItem | null
    theirs: ServiceItem | null
    /** Absent for an item or service-field conflict. "section": a whole section (see `sections`). "move": an item both sides moved (see `move`). */
    kind?: "section" | "move"
    /** For kind "section": the section's three versions. Mine is null when mine deleted it. */
    sections?: { base: ServiceSection | null; mine: ServiceSection | null; theirs: ServiceSection | null }
    /** For kind "move": the id of the section the item sits in on each side. */
    move?: { base: string | null; mine: string | null; theirs: string | null }
}

/** The merged service and the conflicts the merge could not decide. */
export interface MergeResult {
    merged: ChurchService
    conflicts: ItemConflict[]
}

/**
 * One song part's three-way decision. `auto` is what the rule decided
 * ("same" when both sides are equal); null means both sides changed the part
 * differently and the volunteer picks. The "arrangement" choice carries the
 * three arrangement lists in `arrangements`.
 */
export interface PartChoice {
    partId: string
    base: SongPart | null
    mine: SongPart | null
    theirs: SongPart | null
    auto: "mine" | "theirs" | "same" | null
    arrangements?: { base: string[] | null; mine: string[] | null; theirs: string[] | null }
}

const SERVICE_FIELDS = ["name", "date", "advertisedTime", "startTime", "timingMode", "countdownDurationSeconds"] as const

type ServiceFieldName = (typeof SERVICE_FIELDS)[number]

type ConflictChoice = "mine" | "theirs" | { merged: ServiceItem } | { parts: Record<string, "mine" | "theirs"> }

interface ServiceFieldValues {
    field: ServiceFieldName
    base: unknown
    mine: unknown
    theirs: unknown
}

/** Internal shape of a service-field conflict: the per-side values live here so resolveConflict can apply "theirs". */
interface ServiceFieldConflict extends ItemConflict {
    serviceField?: ServiceFieldValues
}

/**
 * Three-way merge of two copies of a Sunday service over their common
 * ancestor (P0-11 n3). Per item id: if mine equals base take theirs, if
 * theirs equals base take mine, if mine equals theirs take it, else keep mine
 * and list an ItemConflict. The same rule runs on the service-level fields
 * (a conflict there has itemId "service:" + field name). Mine's section and
 * item order is kept; items only theirs has are appended to the same section;
 * Items are matched by id across all sections: an item one side moved is taken
 * from that side; an item both sides moved to different sections is a conflict
 * with itemId "move:" + id.
 * a section only theirs has (and base did not have) is added after the section
 * that precedes it in theirs, or at the end. Equality is canonical JSON.
 */
export function mergeServices(base: ChurchService | null, mine: ChurchService, theirs: ChurchService): MergeResult {
    const conflicts: ItemConflict[] = []
    const merged: ChurchService = { ...mine, sections: [] }
    const target = merged as unknown as Record<string, unknown>
    for (const field of SERVICE_FIELDS) {
        const baseValue = base ? base[field] : null
        const outcome = threeWay(baseValue, mine[field], theirs[field])
        target[field] = outcome.value
        if (outcome.conflict) conflicts.push(serviceFieldConflict(field, baseValue, mine[field], theirs[field]))
    }
    const baseAt = locateItems(base)
    const mineAt = locateItems(mine)
    const theirsAt = locateItems(theirs)
    const mineSectionIds = new Set(mine.sections.map((s) => s.id))
    for (const section of mine.sections) {
        const theirsSection = theirs.sections.find((s) => s.id === section.id) ?? null
        const mineItems = itemMap(section)
        const items: ServiceItem[] = []
        for (const item of section.items) {
            const baseAtItem = baseAt.get(item.id) ?? null
            const theirsAtItem = theirsAt.get(item.id) ?? null
            let lives = whereItemLives(baseAtItem?.sectionId ?? null, section.id, theirsAtItem?.sectionId ?? null)
            if (lives === "theirs" && theirsAtItem && !mineSectionIds.has(theirsAtItem.sectionId)) lives = "mine"
            if (lives === "theirs") continue // theirs moved it alone; it is placed with theirs' section below
            const baseItem = baseAtItem?.item ?? null
            const theirsItem = theirsAtItem?.item ?? null
            const outcome = threeWay(baseItem, item, theirsItem)
            if (outcome.value) items.push(outcome.value)
            if (outcome.conflict) conflicts.push({ itemId: item.id, sectionId: section.id, base: baseItem, mine: item, theirs: theirsItem })
            if (lives === "conflict" && theirsAtItem) {
                conflicts.push({ itemId: "move:" + item.id, sectionId: section.id, base: baseItem, mine: item, theirs: theirsItem, kind: "move", move: { base: baseAtItem?.sectionId ?? null, mine: section.id, theirs: theirsAtItem.sectionId } })
            }
        }
        for (const item of theirsSection?.items ?? []) {
            if (mineItems.has(item.id)) continue
            const baseAtItem = baseAt.get(item.id) ?? null
            const mineAtItem = mineAt.get(item.id) ?? null
            if (mineAtItem !== null && whereItemLives(baseAtItem?.sectionId ?? null, mineAtItem.sectionId, section.id) !== "theirs") continue // mine has it in another section and keeps it there
            const baseItem = baseAtItem?.item ?? null
            const mineItem = mineAtItem?.item ?? null
            const outcome = threeWay(baseItem, mineItem, item)
            if (outcome.value) items.push(outcome.value)
            if (outcome.conflict) conflicts.push({ itemId: item.id, sectionId: section.id, base: baseItem, mine: mineItem, theirs: item })
        }
        merged.sections.push({ ...section, items })
    }
    keepSectionsTheirsChanged(merged, base, mine, theirs, conflicts)
    addTheirsOnlySections(merged, base, mine, theirs)
    return { merged, conflicts }
}

/**
 * Put a copy of theirs' version of `section` into merged.sections, right after
 * the nearest section that comes before it in theirs and is already in merged.
 * When no section before it is in merged, it goes at the end.
 */
function insertSectionLikeTheirs(merged: ChurchService, theirs: ChurchService, section: ServiceSection): void {
    const copy = JSON.parse(JSON.stringify(section)) as ServiceSection
    const position = theirs.sections.findIndex((s) => s.id === section.id)
    for (let i = position - 1; i >= 0; i--) {
        const at = merged.sections.findIndex((s) => s.id === theirs.sections[i].id)
        if (at !== -1) {
            merged.sections.splice(at + 1, 0, copy)
            return
        }
    }
    merged.sections.push(copy)
}

/**
 * A section in base that mine deleted. If theirs left it as it was, it stays
 * deleted. If theirs changed it (its fields or any item in it), keep theirs'
 * version in the result and list a conflict with itemId "section:" + id, so
 * the edit is never dropped silently.
 */
function keepSectionsTheirsChanged(merged: ChurchService, base: ChurchService | null, mine: ChurchService, theirs: ChurchService, conflicts: ItemConflict[]): void {
    if (base === null) return
    for (const baseSection of base.sections) {
        if (mine.sections.some((s) => s.id === baseSection.id)) continue
        const theirsSection = theirs.sections.find((s) => s.id === baseSection.id)
        if (!theirsSection) continue
        if (canonicalJson(theirsSection) === canonicalJson(baseSection)) continue
        insertSectionLikeTheirs(merged, theirs, theirsSection)
        conflicts.push({ itemId: "section:" + baseSection.id, sectionId: baseSection.id, base: null, mine: null, theirs: null, kind: "section", sections: { base: baseSection, mine: null, theirs: theirsSection } })
    }
}

/** A section only theirs has (not in mine, not in base) is new on their side: add it with its items. */
function addTheirsOnlySections(merged: ChurchService, base: ChurchService | null, mine: ChurchService, theirs: ChurchService): void {
    for (const section of theirs.sections) {
        if (mine.sections.some((s) => s.id === section.id)) continue
        if (base?.sections.some((s) => s.id === section.id)) continue
        insertSectionLikeTheirs(merged, theirs, section)
    }
}

/**
 * Apply the volunteer's choice to one conflict and remove it from the
 * result. An item conflict takes "mine", "theirs", a ready-made { merged }
 * item, or { parts } for a song (per-part picks applied with
 * applySongPartChoices). A service-field conflict takes "mine" or "theirs".
 * A section conflict (itemId "section:" + id; mine deleted the section, theirs
 * changed it) takes "mine" (stays deleted) or "theirs" (theirs' section is kept).
 * A move conflict (itemId "move:" + id) takes "mine" or "theirs" and puts the
 * item in that side's section.
 * Throws when the id is not a conflict in the result or the choice does not
 * fit the conflict.
 */
export function resolveConflict(result: MergeResult, itemId: string, choice: ConflictChoice): MergeResult {
    const index = result.conflicts.findIndex((entry) => entry.itemId === itemId)
    if (index === -1) throw new Error("That conflict is not in the merge result")
    const conflict = result.conflicts[index]
    const merged = JSON.parse(JSON.stringify(result.merged)) as ChurchService
    if (itemId.startsWith("service:")) resolveServiceConflict(merged, conflict, choice)
    else if (itemId.startsWith("section:")) resolveSectionConflict(merged, conflict, choice)
    else if (itemId.startsWith("move:")) resolveMoveConflict(merged, conflict, choice)
    else resolveItemConflict(merged, conflict, choice)
    return { merged, conflicts: result.conflicts.filter((_, i) => i !== index) }
}

/**
 * The simpler record-level rule for shows (song records): the same three-way
 * equality as mergeServices. Returns the chosen value (mine on a conflict)
 * and whether the two sides changed the record differently.
 */
export function mergeRecord<T>(base: T | null, mine: T, theirs: T): { value: T; conflict: boolean } {
    if (base !== null && canonicalJson(mine) === canonicalJson(base)) return { value: theirs, conflict: false }
    if (base !== null && canonicalJson(theirs) === canonicalJson(base)) return { value: mine, conflict: false }
    if (canonicalJson(mine) === canonicalJson(theirs)) return { value: mine, conflict: false }
    return { value: mine, conflict: true }
}

/**
 * The per-part decisions for one song item (John, 2026-12-07): parts matched
 * by SongPart.id, in mine's part order then parts only theirs has, each with
 * its three-way result. When both sides changed the arrangement differently
 * from base, an extra choice with partId "arrangement" carries the three
 * lists for the volunteer to pick between.
 */
export function songPartChoices(base: ServiceItem | null, mine: ServiceItem, theirs: ServiceItem): PartChoice[] {
    const choices: PartChoice[] = []
    for (const id of partOrder(mine, theirs)) {
        const basePart = base ? findPart(base, id) : null
        const minePart = findPart(mine, id)
        const theirsPart = findPart(theirs, id)
        choices.push({ partId: id, base: basePart, mine: minePart, theirs: theirsPart, auto: partAuto(basePart, minePart, theirsPart) })
    }
    const baseArrangement = base ? (base.arrangement ?? null) : null
    const mineArrangement = mine.arrangement ?? null
    const theirsArrangement = theirs.arrangement ?? null
    if (partAuto(baseArrangement, mineArrangement, theirsArrangement) === null) {
        choices.push({ partId: "arrangement", base: null, mine: null, theirs: null, auto: null, arrangements: { base: baseArrangement, mine: mineArrangement, theirs: theirsArrangement } })
    }
    return choices
}

/**
 * Build the merged song item: parts the three-way rule decides take that
 * side, undecided parts take the pick (a missing pick keeps mine), in mine's
 * part order then parts only theirs has. The "arrangement" pick works the
 * same way. Pass `base` for the full three-way rule; without it, parts that
 * differ fall back to picks.
 */
export function applySongPartChoices(mine: ServiceItem, theirs: ServiceItem, picks: Record<string, "mine" | "theirs">, base?: ServiceItem | null): ServiceItem {
    const parts: SongPart[] = []
    for (const id of partOrder(mine, theirs)) {
        const minePart = findPart(mine, id)
        const theirsPart = findPart(theirs, id)
        const basePart = base ? findPart(base, id) : undefined
        const side = decidedSide(partAuto(basePart, minePart, theirsPart), picks[id])
        const value = side === "theirs" ? theirsPart : minePart
        if (value) parts.push(value)
    }
    const mineArrangement = mine.arrangement ?? null
    const theirsArrangement = theirs.arrangement ?? null
    const baseArrangement = base ? (base.arrangement ?? null) : undefined
    const arrangement = decidedSide(partAuto(baseArrangement, mineArrangement, theirsArrangement), picks.arrangement) === "theirs" ? theirsArrangement : mineArrangement
    const item: ServiceItem = { ...mine }
    if (parts.length) item.parts = parts
    else delete item.parts
    if (arrangement !== null) item.arrangement = arrangement
    else delete item.arrangement
    return item
}

function threeWay<T>(base: T | null, mine: T | null, theirs: T | null): { value: T | null; conflict: boolean } {
    if (canonicalJson(mine) === canonicalJson(base)) return { value: theirs, conflict: false }
    if (canonicalJson(theirs) === canonicalJson(base)) return { value: mine, conflict: false }
    if (canonicalJson(mine) === canonicalJson(theirs)) return { value: mine, conflict: false }
    return { value: mine, conflict: true }
}

function serviceFieldConflict(field: ServiceFieldName, base: unknown, mine: unknown, theirs: unknown): ItemConflict {
    const conflict: ServiceFieldConflict = { itemId: "service:" + field, sectionId: "", base: null, mine: null, theirs: null, serviceField: { field, base, mine, theirs } }
    return conflict
}

interface LocatedItem {
    sectionId: string
    item: ServiceItem
}

/** Every item of a service by id, with the id of the section it sits in. The first copy wins if an id repeats. */
function locateItems(service: ChurchService | null): Map<string, LocatedItem> {
    const map = new Map<string, LocatedItem>()
    for (const section of service?.sections ?? []) {
        for (const item of section.items) {
            if (!map.has(item.id)) map.set(item.id, { sectionId: section.id, item })
        }
    }
    return map
}

/**
 * Which side decides the section of an item that both sides have: "mine" or
 * "theirs" when only that side moved it, "conflict" when both moved it to
 * different sections (or both added it in different sections).
 */
function whereItemLives(baseSection: string | null, mineSection: string, theirsSection: string | null): "mine" | "theirs" | "conflict" {
    if (theirsSection === null || theirsSection === mineSection) return "mine"
    if (baseSection === null) return "conflict"
    if (mineSection === baseSection) return "theirs"
    if (theirsSection === baseSection) return "mine"
    return "conflict"
}

function itemMap(section: ServiceSection | null): Map<string, ServiceItem> {
    const map = new Map<string, ServiceItem>()
    for (const item of section?.items ?? []) {
        if (!map.has(item.id)) map.set(item.id, item)
    }
    return map
}

function resolveServiceConflict(merged: ChurchService, conflict: ItemConflict, choice: ConflictChoice): void {
    if (choice === "mine") return
    if (choice !== "theirs") throw new Error("A service field conflict resolves to mine or theirs")
    const values = (conflict as ServiceFieldConflict).serviceField
    if (!values) throw new Error("This conflict does not carry both versions of the field")
    const target = merged as unknown as Record<string, unknown>
    target[values.field] = values.theirs
}

function resolveSectionConflict(merged: ChurchService, conflict: ItemConflict, choice: ConflictChoice): void {
    if (choice !== "mine" && choice !== "theirs") throw new Error("A section conflict resolves to mine or theirs")
    const versions = conflict.sections
    if (!versions) throw new Error("This conflict does not carry both versions of the section")
    const chosen = versions[choice]
    const at = merged.sections.findIndex((s) => s.id === conflict.sectionId)
    if (chosen === null) {
        if (at !== -1) merged.sections.splice(at, 1)
        return
    }
    const copy = JSON.parse(JSON.stringify(chosen)) as ServiceSection
    if (at === -1) merged.sections.push(copy)
    else merged.sections[at] = copy
}

function resolveMoveConflict(merged: ChurchService, conflict: ItemConflict, choice: ConflictChoice): void {
    if (choice !== "mine" && choice !== "theirs") throw new Error("A move conflict resolves to mine or theirs")
    const places = conflict.move
    if (!places) throw new Error("This conflict does not carry both places of the item")
    const itemId = conflict.itemId.slice("move:".length)
    const target = merged.sections.find((s) => s.id === places[choice]) ?? merged.sections[merged.sections.length - 1]
    if (!target) return
    for (const section of merged.sections) {
        const index = section.items.findIndex((existing) => existing.id === itemId)
        if (index === -1) continue
        const [item] = section.items.splice(index, 1)
        target.items.push(item)
        return
    }
}

function resolveItemConflict(merged: ChurchService, conflict: ItemConflict, choice: ConflictChoice): void {
    let item: ServiceItem | null
    if (choice === "mine") item = conflict.mine
    else if (choice === "theirs") item = conflict.theirs
    else if ("merged" in choice) item = choice.merged
    else {
        if (conflict.mine === null || conflict.theirs === null) throw new Error("One side deleted this item, so its song parts cannot be chosen")
        item = applySongPartChoices(conflict.mine, conflict.theirs, choice.parts, conflict.base)
    }
    placeItem(merged, conflict, item)
}

function placeItem(merged: ChurchService, conflict: ItemConflict, item: ServiceItem | null): void {
    if (item !== null && item.id === conflict.itemId) {
        for (const section of merged.sections) {
            const index = section.items.findIndex((existing) => existing.id === item.id)
            if (index !== -1) {
                section.items[index] = item
                return
            }
        }
    }
    for (const section of merged.sections) section.items = section.items.filter((existing) => existing.id !== conflict.itemId)
    if (item === null) return
    for (const section of merged.sections) {
        const index = section.items.findIndex((existing) => existing.id === item.id)
        if (index !== -1) {
            section.items[index] = item
            return
        }
    }
    const target = merged.sections.find((s) => s.id === conflict.sectionId) ?? merged.sections[merged.sections.length - 1]
    target?.items.push(item)
}

function partOrder(mine: ServiceItem, theirs: ServiceItem): string[] {
    const ids: string[] = []
    for (const part of mine.parts || []) {
        if (!ids.includes(part.id)) ids.push(part.id)
    }
    for (const part of theirs.parts || []) {
        if (!ids.includes(part.id)) ids.push(part.id)
    }
    return ids
}

function findPart(item: ServiceItem, id: string): SongPart | null {
    return (item.parts || []).find((part) => part.id === id) ?? null
}

function partAuto(base: unknown, mine: unknown, theirs: unknown): "mine" | "theirs" | "same" | null {
    if (canonicalJson(mine) === canonicalJson(theirs)) return "same"
    if (base !== undefined && canonicalJson(mine) === canonicalJson(base)) return "theirs"
    if (base !== undefined && canonicalJson(theirs) === canonicalJson(base)) return "mine"
    return null
}

function decidedSide(auto: "mine" | "theirs" | "same" | null, pick: "mine" | "theirs" | undefined): "mine" | "theirs" {
    if (auto === null) return pick ?? "mine"
    return auto === "theirs" ? "theirs" : "mine"
}
