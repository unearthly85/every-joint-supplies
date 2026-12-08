/**
 * Pure helpers for the version graph: heads, ancestry, and the relation
 * between two head sets. A stamp is anything with an id and parent ids, so
 * VersionStamp from versions.ts fits as-is and tests can use made-up ids.
 * Parents that point at an id we have not received are ignored for ancestry.
 */

/** The part of a version stamp the graph needs: an id and its parent ids. */
export interface StampLike {
    id: string
    parents: string[]
}

function byId(stamps: StampLike[]): Map<string, StampLike> {
    return new Map(stamps.map((s) => [s.id, s]))
}

/** The version ids that are not a parent of any other version, sorted. */
export function heads(stamps: StampLike[]): string[] {
    const parented = new Set<string>()
    for (const s of stamps) {
        for (const p of s.parents) parented.add(p)
    }
    return stamps
        .filter((s) => !parented.has(s.id))
        .map((s) => s.id)
        .sort()
}

/** True when `a` is an ancestor of `b`: follow the parents of `b`, with a visited set so cycles do not hang. Parents that point at unknown ids are ignored. */
export function isAncestor(stamps: StampLike[], a: string, b: string): boolean {
    const index = byId(stamps)
    const visited = new Set<string>()
    const stack = [...(index.get(b)?.parents ?? [])]
    while (stack.length > 0) {
        const id = stack.pop() as string
        if (visited.has(id)) continue
        visited.add(id)
        const node = index.get(id)
        if (!node) continue
        if (id === a) return true
        stack.push(...node.parents)
    }
    return false
}

/**
 * Compare two head sets: equal -> "same"; every head of mine is an ancestor
 * of (or equal to) some head of theirs -> "theirs-ahead"; the reverse ->
 * "mine-ahead"; anything else -> "diverged".
 */
export function relation(stamps: StampLike[], mine: string[], theirs: string[]): "same" | "theirs-ahead" | "mine-ahead" | "diverged" {
    const theirsSet = new Set(theirs)
    if (mine.length === theirs.length && mine.every((id) => theirsSet.has(id))) return "same"
    const covers = (from: string[], to: string[]): boolean => from.every((h) => to.some((t) => h === t || isAncestor(stamps, h, t)))
    if (covers(mine, theirs)) return "theirs-ahead"
    if (covers(theirs, mine)) return "mine-ahead"
    return "diverged"
}

/**
 * The lowest common ancestors of two versions: ids that are ancestors of
 * both, and not ancestors of another common ancestor. Sorted.
 */
export function commonAncestors(stamps: StampLike[], a: string, b: string): string[] {
    const ancestorsOf = (start: string): Set<string> => {
        const index = byId(stamps)
        const result = new Set<string>()
        const visited = new Set<string>()
        const stack = [...(index.get(start)?.parents ?? [])]
        while (stack.length > 0) {
            const id = stack.pop() as string
            if (visited.has(id)) continue
            visited.add(id)
            const node = index.get(id)
            if (!node) continue
            result.add(id)
            stack.push(...node.parents)
        }
        return result
    }
    const ancA = ancestorsOf(a)
    const ancB = ancestorsOf(b)
    const common = [...ancA].filter((id) => ancB.has(id))
    return common.filter((id) => !common.some((other) => other !== id && isAncestor(stamps, id, other))).sort()
}

/** The parent ids that no known stamp provides: versions we have not received yet. Sorted. */
export function missingParents(stamps: StampLike[]): string[] {
    const known = new Set(stamps.map((s) => s.id))
    const missing = new Set<string>()
    for (const s of stamps) {
        for (const p of s.parents) {
            if (!known.has(p)) missing.add(p)
        }
    }
    return [...missing].sort()
}
