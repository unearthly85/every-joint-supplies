import WebSocket, { WebSocketServer } from "ws"
import type { HostFolder } from "../crypto/vault"
import { serveFolder, type SyncLink, type SyncRequest, type SyncResponse } from "./exchange"
import { openMessage, sealMessage } from "./joincode"
import { isJoinWireRequest, type JoinDesk } from "./joindesk"

/** The largest message the transport accepts, in bytes: 32 MiB. */
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024

/** How long one request waits for its reply before it rejects, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 10_000

/** One sealed sync frame: the request id, so a reply can be matched to its request, and the request or the reply itself. */
type SyncFrame = { id: string; msg: SyncRequest | SyncResponse }

/** Turn one incoming WebSocket payload into text; with the default binary type a text message arrives as a single Buffer. */
function toText(data: WebSocket.RawData): string {
    if (Array.isArray(data)) return Buffer.concat(data).toString("utf8")
    if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString("utf8")
    return data.toString("utf8")
}

/**
 * Start the sync node: a WebSocket server that serves one host folder to
 * sealed sync messages (P0-11 n7). Every text message must open with the sync
 * access key and carry a request frame; anything else — plain JSON, a wrong
 * key, a tampered or malformed frame, or a message over 32 MiB — gets no
 * reply and its socket is closed without details. The default host is
 * 127.0.0.1 and the default port is 0 (an ephemeral port); the returned port
 * is the one actually bound, and close() ends the server and drops its
 * connections. Only the node process calls this; an editor connects with
 * connectNode.
 */
export async function startNodeServer(opts: { folder: HostFolder; accessKey: Uint8Array; host?: string; port?: number; desk?: JoinDesk }): Promise<{
    port: number
    close(): Promise<void>
}> {
    const wss = new WebSocketServer({ host: opts.host ?? "127.0.0.1", port: opts.port ?? 0, maxPayload: MAX_MESSAGE_BYTES })
    const serving = serveFolder(opts.folder)
    await new Promise<void>((resolve, reject) => {
        wss.once("listening", resolve)
        wss.once("error", reject)
    })
    const port = (wss.address() as WebSocket.AddressInfo).port

    async function answer(socket: WebSocket, data: WebSocket.RawData): Promise<void> {
        try {
            const opened = await openMessage<unknown>(opts.accessKey, toText(data))
            const frame = opened as Partial<SyncFrame> | null
            if (frame === null || typeof frame !== "object" || typeof frame.id !== "string" || typeof frame.msg !== "object" || frame.msg === null) {
                socket.close()
                return
            }
            const reply = isJoinWireRequest(frame.msg) && opts.desk !== undefined ? await opts.desk.handle(frame.msg) : await serving.request(frame.msg as SyncRequest)
            socket.send(await sealMessage(opts.accessKey, { id: frame.id, msg: reply }))
        } catch {
            socket.close()
        }
    }

    wss.on("connection", (socket) => {
        socket.on("error", () => socket.terminate())
        let queue: Promise<void> = Promise.resolve()
        socket.on("message", (data) => {
            queue = queue.then(() => answer(socket, data))
        })
    })

    return {
        port,
        async close(): Promise<void> {
            for (const client of wss.clients) client.terminate()
            await new Promise<void>((resolve) => {
                wss.close(() => resolve())
            })
        }
    }
}

/**
 * Connect an editor to a sync node as a SyncLink (P0-11 n7): one request per
 * message, each on its own WebSocket, and every reply is matched to its
 * request by an id inside the sealed frame. The request rejects when the node
 * does not answer in time (10 seconds by default), when the connection is
 * refused, or when the connection dies first — syncWith turns that into
 * reachable: false, "not synced yet". Nothing about a key is ever logged.
 */
export function connectNode(opts: { url: string; accessKey: Uint8Array; timeoutMs?: number }): SyncLink {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    let nextId = 0
    return {
        request(msg: SyncRequest): Promise<SyncResponse> {
            const id = String(++nextId)
            return new Promise<SyncResponse>((resolve, reject) => {
                const socket = new WebSocket(opts.url, { maxPayload: MAX_MESSAGE_BYTES })
                let settled = false

                function settle(finish: () => void): void {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    finish()
                    socket.terminate()
                }

                const timer = setTimeout(() => settle(() => reject(new Error("The node did not answer in time."))), timeoutMs)

                socket.on("open", () => {
                    void sealMessage(opts.accessKey, { id, msg })
                        .then((text) => {
                            socket.send(text)
                        })
                        .catch(() => settle(() => reject(new Error("The request could not be sealed."))))
                })

                socket.on("message", (data) => {
                    void openMessage<{ id: string; msg: SyncResponse }>(opts.accessKey, toText(data))
                        .then((frame) => {
                            if (frame?.id === id) settle(() => resolve(frame.msg))
                        })
                        .catch(() => settle(() => reject(new Error("The node sent a message that could not be opened."))))
                })

                socket.on("error", () => settle(() => reject(new Error("Could not reach the node."))))
                socket.on("close", () => settle(() => reject(new Error("The node closed the connection before it answered."))))
            })
        }
    }
}
