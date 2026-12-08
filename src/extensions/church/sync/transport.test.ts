import { afterEach, describe, expect, it } from "vitest"
import WebSocket, { WebSocketServer } from "ws"
import { newKey } from "../crypto/envelope"
import { memoryFolder } from "../crypto/vault"
import { syncWith } from "./exchange"
import { newAccessKey, openMessage, sealMessage } from "./joincode"
import { listVersions, storeVersion } from "./replica"
import { connectNode, startNodeServer } from "./transport"
import { makeVersion } from "./versions"

const recordId = "sunday-1"
const device = "office-pc"

/** The WebSocket server the current test started, closed after each test. */
let openServer: { port: number; close(): Promise<void> } | null = null

afterEach(async () => {
    if (openServer !== null) await openServer.close()
    openServer = null
})

/** A raw WebSocket client to the node: collects everything it receives and resolves when the connection ends. */
async function openRawClient(url: string): Promise<{ socket: WebSocket; received: string[]; closed: Promise<void> }> {
    const socket = new WebSocket(url)
    const received: string[] = []
    socket.on("error", () => socket.terminate())
    socket.on("message", (data) => received.push(data.toString()))
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()))
    await new Promise<void>((resolve) => socket.once("open", () => resolve()))
    return { socket, received, closed }
}

/** A WebSocket server on 127.0.0.1 with an ephemeral port that answers nothing (or whatever the test says), to drive the client's failure paths. */
async function startDumbServer(onMessage?: (socket: WebSocket, data: string) => void): Promise<{ port: number; close(): Promise<void> }> {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 })
    await new Promise<void>((resolve) => {
        wss.once("listening", () => resolve())
    })
    wss.on("connection", (socket) => {
        socket.on("error", () => socket.terminate())
        socket.on("message", (data) => {
            if (onMessage !== undefined) onMessage(socket, data.toString())
        })
    })
    return {
        port: (wss.address() as WebSocket.AddressInfo).port,
        async close(): Promise<void> {
            for (const client of wss.clients) client.terminate()
            await new Promise<void>((resolve) => {
                wss.close(() => resolve())
            })
        }
    }
}

describe("sync over the node", () => {
    it("pulls and pushes version files between the editor and the node", async () => {
        const churchKey = await newKey()
        const accessKey = await newAccessKey()
        const nodeFolder = memoryFolder()
        const editorFolder = memoryFolder()
        const v1 = await makeVersion(churchKey, "order", recordId, { title: "Node cut", text: "Little lantern on the hill" }, [], "node-pc", 1)
        await storeVersion(nodeFolder, churchKey, "order", recordId, v1)
        const v2 = await makeVersion(churchKey, "order", recordId, { title: "Editor cut", text: "Little lantern on the hill, second verse" }, [v1.stamp.id], device, 2)
        await storeVersion(editorFolder, churchKey, "order", recordId, v2)
        const node = await startNodeServer({ folder: nodeFolder, accessKey })
        openServer = node
        const result = await syncWith(editorFolder, connectNode({ url: `ws://127.0.0.1:${node.port}`, accessKey }))
        expect(result).toEqual({ pulled: 1, pushed: 1, conflicts: [], reachable: true })
        const nodeNames = (await listVersions(nodeFolder)).map((l) => l.name).sort()
        const editorNames = (await listVersions(editorFolder)).map((l) => l.name).sort()
        expect(editorNames).toEqual(nodeNames)
        expect(editorNames).toHaveLength(2)
        for (const name of editorNames) expect(editorFolder.files.get(name)).toBe(nodeFolder.files.get(name))
    })

    it("serves nothing and fails every request when the access key is wrong", async () => {
        const churchKey = await newKey()
        const accessKey = await newAccessKey()
        const wrongKey = await newAccessKey()
        const nodeFolder = memoryFolder()
        const v1 = await makeVersion(churchKey, "order", recordId, { title: "Node cut" }, [], "node-pc", 1)
        await storeVersion(nodeFolder, churchKey, "order", recordId, v1)
        const node = await startNodeServer({ folder: nodeFolder, accessKey })
        openServer = node
        const editorFolder = memoryFolder()
        const v2 = await makeVersion(churchKey, "order", recordId, { title: "Editor cut" }, [v1.stamp.id], device, 2)
        await storeVersion(editorFolder, churchKey, "order", recordId, v2)
        const link = connectNode({ url: `ws://127.0.0.1:${node.port}`, accessKey: wrongKey })
        await expect(link.request({ op: "list" })).rejects.toThrow()
        const result = await syncWith(editorFolder, link)
        expect(result).toEqual({ pulled: 0, pushed: 0, conflicts: [], reachable: false })
        expect(nodeFolder.files.size).toBe(1)
        expect(editorFolder.files.size).toBe(1)
    })

    it("reports reachable false and does not throw once the node is stopped", async () => {
        const churchKey = await newKey()
        const accessKey = await newAccessKey()
        const node = await startNodeServer({ folder: memoryFolder(), accessKey })
        openServer = node
        const editorFolder = memoryFolder()
        const v1 = await makeVersion(churchKey, "order", recordId, { title: "Mine" }, [], device, 1)
        await storeVersion(editorFolder, churchKey, "order", recordId, v1)
        const link = connectNode({ url: `ws://127.0.0.1:${node.port}`, accessKey })
        expect((await syncWith(editorFolder, link)).reachable).toBe(true)
        await node.close()
        openServer = null
        const result = await syncWith(editorFolder, link)
        expect(result).toEqual({ pulled: 0, pushed: 0, conflicts: [], reachable: false })
    })
})

describe("the wire stays sealed", () => {
    it("seals every message: the sealed frame opens with the access key and never shows the request in plain text", async () => {
        const accessKey = await newAccessKey()
        const sealed = await sealMessage(accessKey, { id: "1", msg: { op: "list" } })
        expect(sealed).not.toContain(JSON.stringify({ op: "list" }))
        expect(await openMessage(accessKey, sealed)).toEqual({ id: "1", msg: { op: "list" } })
    })

    it("closes a raw socket that sends plain JSON and serves nothing", async () => {
        const churchKey = await newKey()
        const accessKey = await newAccessKey()
        const nodeFolder = memoryFolder()
        const v1 = await makeVersion(churchKey, "order", recordId, { title: "Node cut" }, [], "node-pc", 1)
        await storeVersion(nodeFolder, churchKey, "order", recordId, v1)
        const node = await startNodeServer({ folder: nodeFolder, accessKey })
        openServer = node
        const client = await openRawClient(`ws://127.0.0.1:${node.port}`)
        client.socket.send(JSON.stringify({ op: "list" }))
        await client.closed
        expect(client.received).toHaveLength(0)
        expect(nodeFolder.files.size).toBe(1)
    })

    it("closes a socket whose sealed frames are not request frames", async () => {
        const accessKey = await newAccessKey()
        const nodeFolder = memoryFolder()
        const node = await startNodeServer({ folder: nodeFolder, accessKey })
        openServer = node
        const url = `ws://127.0.0.1:${node.port}`
        const notAnObject = await openRawClient(url)
        notAnObject.socket.send(await sealMessage(accessKey, 5))
        await notAnObject.closed
        expect(notAnObject.received).toHaveLength(0)
        const noId = await openRawClient(url)
        noId.socket.send(await sealMessage(accessKey, { nonsense: true }))
        await noId.closed
        expect(noId.received).toHaveLength(0)
        const noMsg = await openRawClient(url)
        noMsg.socket.send(await sealMessage(accessKey, { id: "1", msg: 5 }))
        await noMsg.closed
        expect(noMsg.received).toHaveLength(0)
        const nullMsg = await openRawClient(url)
        nullMsg.socket.send(await sealMessage(accessKey, { id: "1", msg: null }))
        await nullMsg.closed
        expect(nullMsg.received).toHaveLength(0)
        const nullFrame = await openRawClient(url)
        nullFrame.socket.send(await sealMessage(accessKey, null))
        await nullFrame.closed
        expect(nullFrame.received).toHaveLength(0)
        expect(nodeFolder.files.size).toBe(0)
    })

    it("refuses a message over 32 MiB and serves nothing", async () => {
        const churchKey = await newKey()
        const accessKey = await newAccessKey()
        const nodeFolder = memoryFolder()
        const v1 = await makeVersion(churchKey, "order", recordId, { title: "Node cut" }, [], "node-pc", 1)
        await storeVersion(nodeFolder, churchKey, "order", recordId, v1)
        const node = await startNodeServer({ folder: nodeFolder, accessKey })
        openServer = node
        const client = await openRawClient(`ws://127.0.0.1:${node.port}`)
        client.socket.send("a".repeat(33 * 1024 * 1024))
        await client.closed
        expect(client.received).toHaveLength(0)
        expect(nodeFolder.files.size).toBe(1)
    })
})

describe("connectNode gives up", () => {
    it("rejects when the node does not answer in time", async () => {
        const accessKey = await newAccessKey()
        const dumb = await startDumbServer()
        openServer = dumb
        const link = connectNode({ url: `ws://127.0.0.1:${dumb.port}`, accessKey, timeoutMs: 200 })
        await expect(link.request({ op: "list" })).rejects.toThrow("The node did not answer in time.")
    })

    it("rejects when the node answers with something it cannot open", async () => {
        const accessKey = await newAccessKey()
        const dumb = await startDumbServer((socket) => {
            socket.send("plain text, not an envelope")
        })
        openServer = dumb
        const link = connectNode({ url: `ws://127.0.0.1:${dumb.port}`, accessKey, timeoutMs: 2_000 })
        await expect(link.request({ op: "list" })).rejects.toThrow("The node sent a message that could not be opened.")
    })

    it("ignores sealed frames that are not its reply", async () => {
        const accessKey = await newAccessKey()
        const dumb = await startDumbServer(async (socket) => {
            socket.send(await sealMessage(accessKey, { id: "another-id", msg: { ok: true, names: [] } }))
            socket.send(await sealMessage(accessKey, null))
            socket.send(await sealMessage(accessKey, 5))
        })
        openServer = dumb
        const link = connectNode({ url: `ws://127.0.0.1:${dumb.port}`, accessKey, timeoutMs: 300 })
        await expect(link.request({ op: "list" })).rejects.toThrow("The node did not answer in time.")
    })

    it("rejects a request it cannot seal with a broken access key", async () => {
        const accessKey = await newAccessKey()
        const node = await startNodeServer({ folder: memoryFolder(), accessKey })
        openServer = node
        const link = connectNode({ url: `ws://127.0.0.1:${node.port}`, accessKey: new Uint8Array(3) })
        await expect(link.request({ op: "list" })).rejects.toThrow("The request could not be sealed.")
    })
})
