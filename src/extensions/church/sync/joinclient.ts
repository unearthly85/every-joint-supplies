import WebSocket from "ws"
import { openMessage, sealMessage } from "./joincode"
import type { JoinWireReply, JoinWireRequest } from "./joindesk"

const DEFAULT_TIMEOUT_MS = 10_000

function toText(data: WebSocket.RawData): string {
    if (Array.isArray(data)) return Buffer.concat(data).toString("utf8")
    if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString("utf8")
    return data.toString("utf8")
}

export function joinNode(opts: { url: string; accessKey: Uint8Array; timeoutMs?: number }): { ask(msg: JoinWireRequest): Promise<JoinWireReply> } {
    let nextId = 0
    return {
        ask(msg: JoinWireRequest): Promise<JoinWireReply> {
            const id = "j" + ++nextId
            return new Promise<JoinWireReply>((resolve, reject) => {
                const socket = new WebSocket(opts.url)
                let settled = false
                function settle(finish: () => void): void {
                    if (settled) return
                    settled = true
                    clearTimeout(timer)
                    finish()
                    socket.terminate()
                }
                const timer = setTimeout(() => settle(() => reject(new Error("The node did not answer in time."))), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
                socket.on("open", () => {
                    void sealMessage(opts.accessKey, { id, msg })
                        .then((text) => socket.send(text))
                        .catch(() => settle(() => reject(new Error("The request could not be sealed."))))
                })
                socket.on("message", (data) => {
                    void openMessage<{ id: string; msg: JoinWireReply }>(opts.accessKey, toText(data))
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
