export const CHURCH_SYNC_CHANNEL = "EJS_CHURCH_SYNC"

export interface ChurchSyncApi {
    send(channel: string, data: any): void
    receive(channel: string, fn: (msg: any) => void, id?: string): void
    removeListener(channel: string, id: string): void
}

const NO_ANSWER = "The church sync did not answer. Try again."

const NO_TEXT = "Something went wrong with church sync."

export function createChurchSyncClient(api: ChurchSyncApi, timeoutMs = 30000) {
    let counter = 0

    return function request(action: string, payload?: object): Promise<any> {
        counter += 1
        const id = "cs-" + counter

        return new Promise((resolve, reject) => {
            let settled = false

            const cleanup = () => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                api.removeListener(CHURCH_SYNC_CHANNEL, id)
            }

            const timer = setTimeout(() => {
                cleanup()
                reject(new Error(NO_ANSWER))
            }, timeoutMs)

            api.receive(
                CHURCH_SYNC_CHANNEL,
                (msg: any) => {
                    if (settled || msg === null || typeof msg !== "object" || msg.id !== id) return
                    cleanup()
                    if (msg.ok) {
                        resolve(msg.result)
                    } else {
                        reject(new Error(typeof msg.error === "string" && msg.error !== "" ? msg.error : NO_TEXT))
                    }
                },
                id
            )

            api.send(CHURCH_SYNC_CHANNEL, { id, action, ...payload })
        })
    }
}
