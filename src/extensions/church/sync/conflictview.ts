import type { ServiceItem, SongPart } from "../service/model"
import { resolveConflict, songPartChoices, type ItemConflict, type MergeResult } from "./merge"

export type Pick = "mine" | "theirs" | { parts: Record<string, "mine" | "theirs"> }

export interface PartRow {
    partId: string
    label: string
    mineText: string
    theirsText: string
    needsPick: boolean
    arrangement?: { mine: string[]; theirs: string[] }
}

export interface ConflictRow {
    itemId: string
    kind: "item" | "song" | "service" | "section" | "move"
    title: string
    mineText: string
    theirsText: string
    parts?: PartRow[]
}

function itemText(item: ServiceItem | null): string {
    if (item === null) return "(removed)"
    const pages = (item.slides ?? []).map((p) => p.text).filter((t) => t !== "")
    if (pages.length > 0) return pages.join("\n")
    const parts = (item.parts ?? []).map((p) => p.text).filter((t) => t !== "")
    return parts.join("\n")
}

function partText(part: SongPart | null): string {
    return part === null ? "(removed)" : part.text
}

function rowKind(conflict: ItemConflict): ConflictRow["kind"] {
    if (conflict.itemId.startsWith("service:")) return "service"
    if (conflict.itemId.startsWith("section:")) return "section"
    if (conflict.itemId.startsWith("move:")) return "move"
    if ((conflict.mine?.type ?? conflict.theirs?.type) === "song") return "song"
    return "item"
}

export function conflictRows(result: MergeResult): ConflictRow[] {
    return result.conflicts.map((conflict) => {
        const kind = rowKind(conflict)
        const row: ConflictRow = {
            itemId: conflict.itemId,
            kind,
            title: conflict.mine?.name ?? conflict.theirs?.name ?? conflict.itemId,
            mineText: itemText(conflict.mine),
            theirsText: itemText(conflict.theirs)
        }
        if (kind === "section" && conflict.sections) {
            row.title = conflict.sections.mine?.name ?? conflict.sections.theirs?.name ?? conflict.sectionId
            row.mineText = conflict.sections.mine === null ? "(removed)" : conflict.sections.mine.items.map((i) => i.name).join(", ")
            row.theirsText = conflict.sections.theirs === null ? "(removed)" : conflict.sections.theirs.items.map((i) => i.name).join(", ")
        }
        if (kind === "move" && conflict.move) {
            row.mineText = "In section " + (conflict.move.mine ?? "?")
            row.theirsText = "In section " + (conflict.move.theirs ?? "?")
        }
        if (kind === "song" && conflict.mine !== null && conflict.theirs !== null) {
            row.parts = songPartChoices(conflict.base, conflict.mine, conflict.theirs).map((choice) => {
                const part: PartRow = {
                    partId: choice.partId,
                    label: choice.partId === "arrangement" ? "Order of parts" : (choice.mine?.label ?? choice.theirs?.label ?? choice.partId),
                    mineText: partText(choice.mine),
                    theirsText: partText(choice.theirs),
                    needsPick: choice.auto === null
                }
                if (choice.arrangements) part.arrangement = { mine: choice.arrangements.mine ?? [], theirs: choice.arrangements.theirs ?? [] }
                return part
            })
        }
        return row
    })
}

export function applyPicks(result: MergeResult, picks: Record<string, Pick>): MergeResult {
    let current = result
    for (const conflict of result.conflicts) {
        const pick = picks[conflict.itemId]
        if (pick === undefined) continue
        try {
            current = resolveConflict(current, conflict.itemId, pick)
        } catch {
            // keep it as a conflict
        }
    }
    return current
}
