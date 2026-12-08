import { networkInterfaces } from "node:os"
import Bonjour from "bonjour-service"
import type { JoinInfo } from "./joincode"

export const NODE_SERVICE_TYPE = "ejs-node"

export interface InterfaceAddress {
    address: string
    family: string | number
    internal: boolean
}

export interface MdnsLike {
    publish(opts: { name: string; type: string; protocol: "tcp"; port: number; txt?: Record<string, string> }): { stop(cb?: () => void): void }
    find(opts: { type: string; protocol: "tcp" }, onUp: (service: FoundService) => void): { stop(): void }
    destroy(): void
}

export interface FoundService {
    name: string
    port: number
    addresses?: string[]
    txt?: Record<string, unknown>
}

export interface DiscoveredNode {
    name: string
    host: string
    port: number
    officeDeviceId?: string
}

export const LAN_LISTEN_HOST = "0.0.0.0"

function isPrivateV4(address: string): boolean {
    if (address.startsWith("10.") || address.startsWith("192.168.")) return true
    const m = /^172\.(\d+)\./.exec(address)
    return m !== null && Number(m[1]) >= 16 && Number(m[1]) <= 31
}

/** The LAN addresses of this computer, best first: private IPv4 (10/8, 172.16/12, 192.168/16), then other IPv4, then IPv6. Loopback and link-local are left out. */
export function lanAddresses(interfaces: Record<string, InterfaceAddress[] | undefined> = networkInterfaces()): string[] {
    const privateV4: string[] = []
    const otherV4: string[] = []
    const v6: string[] = []
    for (const list of Object.values(interfaces)) {
        for (const net of list ?? []) {
            if (net.internal) continue
            const v4 = net.family === "IPv4" || net.family === 4
            if (v4) {
                if (net.address.startsWith("169.254.")) continue
                if (isPrivateV4(net.address)) privateV4.push(net.address)
                else otherV4.push(net.address)
            } else if (!net.address.toLowerCase().startsWith("fe80:") && net.address !== "::1") {
                v6.push(net.address)
            }
        }
    }
    return [...privateV4, ...otherV4, ...v6]
}

export function joinInfoForLan(port: number, accessKeyBase64: string, interfaces?: Record<string, InterfaceAddress[] | undefined>): JoinInfo | null {
    const host = lanAddresses(interfaces)[0]
    if (host === undefined) return null
    return { v: 1, host, port, accessKey: accessKeyBase64 }
}

export function nodeUrl(host: string, port: number): string {
    return host.includes(":") ? `ws://[${host}]:${port}` : `ws://${host}:${port}`
}

/** Announce this church node on the LAN. The announcement carries only the office device id (a hash of a public key), never the access key or the church key. */
export function advertiseNode(opts: { name: string; port: number; officeDeviceId?: string; mdns?: MdnsLike }): { stop(): Promise<void> } {
    const mdns = opts.mdns ?? (new Bonjour() as unknown as MdnsLike)
    const txt: Record<string, string> = { v: "1" }
    if (opts.officeDeviceId !== undefined) txt.dev = opts.officeDeviceId
    const service = mdns.publish({ name: opts.name, type: NODE_SERVICE_TYPE, protocol: "tcp", port: opts.port, txt })
    return {
        async stop(): Promise<void> {
            await new Promise<void>((resolve) => service.stop(() => resolve()))
            if (opts.mdns === undefined) mdns.destroy()
        }
    }
}

function pickAddress(addresses: string[] | undefined): string | null {
    if (!addresses || addresses.length === 0) return null
    return addresses.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? addresses[0]
}

/** Watch the LAN for church nodes. onChange gets the current list each time a node appears or is updated. */
export function browseNodes(onChange: (nodes: DiscoveredNode[]) => void, mdns?: MdnsLike): { stop(): void } {
    const client = mdns ?? (new Bonjour() as unknown as MdnsLike)
    const found = new Map<string, DiscoveredNode>()
    const browser = client.find({ type: NODE_SERVICE_TYPE, protocol: "tcp" }, (service) => {
        const host = pickAddress(service.addresses)
        if (host === null || !Number.isInteger(service.port) || service.port < 1) return
        const dev = service.txt?.dev
        const node: DiscoveredNode = { name: service.name, host, port: service.port }
        if (typeof dev === "string") node.officeDeviceId = dev
        found.set(`${host}:${service.port}`, node)
        onChange([...found.values()])
    })
    return {
        stop(): void {
            browser.stop()
            if (mdns === undefined) client.destroy()
        }
    }
}
