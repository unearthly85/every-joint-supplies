import { describe, expect, it } from "vitest"
import { commonAncestors, heads, isAncestor, missingParents, relation, type StampLike } from "./graph"

const linear: StampLike[] = [
    { id: "v1", parents: [] },
    { id: "v2", parents: ["v1"] },
    { id: "v3", parents: ["v2"] }
]

const fork: StampLike[] = [
    { id: "v1", parents: [] },
    { id: "v2", parents: ["v1"] },
    { id: "v3", parents: ["v1"] }
]

const crissCross: StampLike[] = [
    { id: "v1", parents: [] },
    { id: "v2", parents: ["v1"] },
    { id: "v3", parents: ["v1"] },
    { id: "v4", parents: ["v2", "v3"] },
    { id: "v5", parents: ["v2", "v3"] }
]

describe("heads", () => {
    it("finds the single head of a linear history", () => {
        expect(heads(linear)).toEqual(["v3"])
    })

    it("finds both heads of a fork", () => {
        expect(heads(fork)).toEqual(["v2", "v3"])
    })

    it("finds the heads of a criss-cross", () => {
        expect(heads(crissCross)).toEqual(["v4", "v5"])
    })

    it("is empty when every version is a parent of another (a cycle)", () => {
        const cycle: StampLike[] = [
            { id: "v1", parents: ["v2"] },
            { id: "v2", parents: ["v1"] }
        ]
        expect(heads(cycle)).toEqual([])
    })
})

describe("isAncestor", () => {
    it("follows parents in a linear history", () => {
        expect(isAncestor(linear, "v1", "v3")).toBe(true)
        expect(isAncestor(linear, "v2", "v3")).toBe(true)
        expect(isAncestor(linear, "v3", "v1")).toBe(false)
        expect(isAncestor(linear, "v3", "v3")).toBe(false)
    })

    it("is false across a fork", () => {
        expect(isAncestor(fork, "v2", "v3")).toBe(false)
        expect(isAncestor(fork, "v1", "v3")).toBe(true)
    })

    it("ignores parents that point at unknown ids", () => {
        const withGhost: StampLike[] = [
            { id: "v1", parents: [] },
            { id: "v2", parents: ["v1", "ghost"] }
        ]
        expect(isAncestor(withGhost, "v1", "v2")).toBe(true)
        expect(isAncestor(withGhost, "ghost", "v2")).toBe(false)
    })

    it("does not hang on versions that point at each other", () => {
        const cycle: StampLike[] = [
            { id: "v1", parents: ["v2"] },
            { id: "v2", parents: ["v1"] }
        ]
        expect(isAncestor(cycle, "v1", "v2")).toBe(true)
        expect(isAncestor(cycle, "v2", "v1")).toBe(true)
    })
})

describe("relation", () => {
    it("is same for equal head sets", () => {
        expect(relation(linear, ["v3"], ["v3"])).toBe("same")
        expect(relation(fork, ["v2", "v3"], ["v3", "v2"])).toBe("same")
    })

    it("is theirs-ahead when my head is an ancestor of theirs", () => {
        expect(relation(linear, ["v2"], ["v3"])).toBe("theirs-ahead")
        expect(relation(linear, ["v1"], ["v3"])).toBe("theirs-ahead")
    })

    it("is mine-ahead when their head is an ancestor of mine", () => {
        expect(relation(linear, ["v3"], ["v2"])).toBe("mine-ahead")
        expect(relation(linear, ["v3"], ["v1"])).toBe("mine-ahead")
    })

    it("is diverged for a fork", () => {
        expect(relation(fork, ["v2"], ["v3"])).toBe("diverged")
        expect(relation(fork, ["v3"], ["v2"])).toBe("diverged")
    })

    it("is mine-ahead when their history is inside mine but mine has an extra head", () => {
        expect(relation(fork, ["v2", "v3"], ["v3"])).toBe("mine-ahead")
    })

    it("is diverged for a criss-cross", () => {
        expect(relation(crissCross, ["v4"], ["v5"])).toBe("diverged")
        expect(relation(crissCross, ["v5"], ["v4"])).toBe("diverged")
    })
})

describe("commonAncestors", () => {
    it("finds the fork point", () => {
        expect(commonAncestors(fork, "v2", "v3")).toEqual(["v1"])
    })

    it("finds both merge parents in a criss-cross", () => {
        expect(commonAncestors(crissCross, "v4", "v5")).toEqual(["v2", "v3"])
    })

    it("is empty for unrelated versions", () => {
        const unrelated: StampLike[] = [
            { id: "v1", parents: [] },
            { id: "v2", parents: [] }
        ]
        expect(commonAncestors(unrelated, "v1", "v2")).toEqual([])
    })

    it("does not hang on versions that point at each other", () => {
        const cycle: StampLike[] = [
            { id: "v1", parents: ["v2"] },
            { id: "v2", parents: ["v1"] },
            { id: "v3", parents: ["v1"] },
            { id: "v4", parents: ["v2"] }
        ]
        expect(commonAncestors(cycle, "v3", "v4")).toEqual([])
    })
})

describe("missingParents", () => {
    it("lists a parent no known stamp provides", () => {
        const withGhost: StampLike[] = [
            { id: "v1", parents: [] },
            { id: "v2", parents: ["v1", "ghost"] }
        ]
        expect(missingParents(withGhost)).toEqual(["ghost"])
    })

    it("is empty when every parent is known", () => {
        expect(missingParents(linear)).toEqual([])
        expect(missingParents(crissCross)).toEqual([])
    })
})
