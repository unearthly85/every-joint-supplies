import { mkdir, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { memoryFolder } from "../crypto/vault"
import { ChurchKeyError, ChurchKeys } from "./churchKeys"

const root = join("node_modules", ".ejs-test", "withkey")
afterEach(async () => {
    await rm(root, { recursive: true, force: true })
})

function service(): ChurchKeys {
    return new ChurchKeys({
        dir: root,
        copyFolder: memoryFolder(),
        protector: { available: () => false, protect: (t) => new TextEncoder().encode(t), unprotect: (d) => new TextDecoder().decode(d) },
        readChurchData: async () => []
    })
}

describe("ChurchKeys.withChurchKey", () => {
    it("refuses while there is no key or the church files are locked", async () => {
        await mkdir(root, { recursive: true })
        const keys = service()
        await expect(keys.withChurchKey(async (k) => k.length)).rejects.toBeInstanceOf(ChurchKeyError)
    })

    it("gives the 32-byte church key to fn once the church files are set up", async () => {
        await mkdir(root, { recursive: true })
        const keys = service()
        const setup = await keys.startSetup("Lantern Hill Chapel", "made-up pass phrase")
        await keys.finishSetup(setup.recoveryCode.split("-")[setup.checkGroup - 1])
        expect(await keys.withChurchKey(async (k) => k.length)).toBe(32)
        const a = await keys.withChurchKey(async (k) => Array.from(k))
        const b = await keys.withChurchKey(async (k) => Array.from(k))
        expect(a).toEqual(b)
    })
})

describe("ChurchKeys.adoptChurchKey", () => {
    it("takes the church key and key file from the office, remembers it when it can, and refuses a second time or a mismatched file", async () => {
        const officeDir = join(root, "office")
        const newDir = join(root, "new")
        await mkdir(officeDir, { recursive: true })
        await mkdir(newDir, { recursive: true })
        const make = (dir: string) =>
            new ChurchKeys({
                dir,
                copyFolder: memoryFolder(),
                protector: { available: () => false, protect: (t) => new TextEncoder().encode(t), unprotect: (d) => new TextDecoder().decode(d) },
                readChurchData: async () => []
            })
        const office = make(officeDir)
        const setup = await office.startSetup("Lantern Hill Chapel", "made-up pass phrase")
        await office.finishSetup(setup.recoveryCode.split("-")[setup.checkGroup - 1])
        const file = JSON.parse(readFileSync(join(officeDir, "church-key.json"), "utf8"))
        const key = await office.withChurchKey(async (k) => new Uint8Array(k))
        const newPc = make(newDir)
        const status = await newPc.adoptChurchKey(key, file)
        expect(status).toMatchObject({ state: "unlocked", churchName: "Lantern Hill Chapel" })
        expect(await newPc.withChurchKey(async (k) => Array.from(k))).toEqual(Array.from(key))
        await expect(newPc.adoptChurchKey(key, file)).rejects.toBeInstanceOf(ChurchKeyError)
        const other = make(join(root, "other"))
        await expect(other.adoptChurchKey(new Uint8Array(32).fill(7), file)).rejects.toBeInstanceOf(ChurchKeyError)
    })
})
