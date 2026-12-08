import { describe, expect, it } from "vitest"
import { advertiseNode, browseNodes, joinInfoForLan, lanAddresses, nodeUrl, NODE_SERVICE_TYPE, type FoundService, type InterfaceAddress, type MdnsLike } from "./discovery"
import { decodeJoinCode, encodeJoinCode } from "./joincode"

const KEY_B64 = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA"

function iface(address: string, family: string | number = "IPv4", internal = false): InterfaceAddress {
    return { address, family, internal }
}

/** A fake mDNS: remembers what was published and lets the test report found services. */
function fakeMdns(): MdnsLike & { published: unknown[]; stopped: number; destroyed: number; up: ((s: FoundService) => void) | null; browsing: boolean } {
    const fake = {
        published: [] as unknown[],
        stopped: 0,
        destroyed: 0,
        up: null as ((s: FoundService) => void) | null,
        browsing: false,
        publish(opts: unknown) {
            fake.published.push(opts)
            return {
                stop(cb?: () => void) {
                    fake.stopped++
                    cb?.()
                }
            }
        },
        find(_opts: { type: string; protocol: "tcp" }, onUp: (s: FoundService) => void) {
            fake.up = onUp
            fake.browsing = true
            return {
                stop() {
                    fake.browsing = false
                }
            }
        },
        destroy() {
            fake.destroyed++
        }
    }
    return fake
}

describe("lanAddresses", () => {
    it("puts private IPv4 first, then other IPv4, then IPv6, and skips loopback and link-local", () => {
        const interfaces = {
            lo: [iface("127.0.0.1", "IPv4", true), iface("::1", "IPv6", true)],
            eth0: [iface("203.0.113.7"), iface("fe80::1", "IPv6")],
            wlan0: [iface("192.168.1.20"), iface("2001:db8::5", "IPv6")],
            en0: [iface("169.254.3.4")]
        }
        expect(lanAddresses(interfaces)).toEqual(["192.168.1.20", "203.0.113.7", "2001:db8::5"])
    })

    it("treats 172.16-31 as private and 172.15 or 172.32 as not, and accepts numeric families", () => {
        expect(lanAddresses({ a: [iface("172.15.0.1")], b: [iface("172.20.0.1", 4)], c: [iface("172.32.0.1")] })).toEqual(["172.20.0.1", "172.15.0.1", "172.32.0.1"])
    })

    it("returns an empty list when there is no usable address", () => {
        expect(lanAddresses({ lo: [iface("127.0.0.1", "IPv4", true)] })).toEqual([])
    })
})

describe("joinInfoForLan and nodeUrl", () => {
    it("builds a join code for the best LAN address that decodes back", () => {
        const info = joinInfoForLan(4567, KEY_B64, { wlan0: [iface("10.0.0.8")] })
        expect(info).toEqual({ v: 1, host: "10.0.0.8", port: 4567, accessKey: KEY_B64 })
        expect(decodeJoinCode(encodeJoinCode(info!))).toEqual(info)
    })

    it("returns null when the computer has no LAN address", () => {
        expect(joinInfoForLan(4567, KEY_B64, { lo: [iface("127.0.0.1", "IPv4", true)] })).toBeNull()
    })

    it("puts an IPv6 host in brackets", () => {
        expect(nodeUrl("192.168.1.20", 80)).toBe("ws://192.168.1.20:80")
        expect(nodeUrl("office.local", 80)).toBe("ws://office.local:80")
        expect(nodeUrl("2001:db8::5", 80)).toBe("ws://[2001:db8::5]:80")
    })
})

describe("advertiseNode and browseNodes", () => {
    it("announces the node with only the version and the office device id in txt", async () => {
        const mdns = fakeMdns()
        const ad = advertiseNode({ name: "Lantern Hill office", port: 4567, officeDeviceId: "0123456789abcdef", mdns })
        expect(mdns.published).toEqual([{ name: "Lantern Hill office", type: NODE_SERVICE_TYPE, protocol: "tcp", port: 4567, txt: { v: "1", dev: "0123456789abcdef" } }])
        expect(JSON.stringify(mdns.published)).not.toContain(KEY_B64)
        await ad.stop()
        expect(mdns.stopped).toBe(1)
        expect(mdns.destroyed).toBe(0)
    })

    it("lists found nodes once each, prefers IPv4, and ignores services without an address or port", () => {
        const mdns = fakeMdns()
        const seen: unknown[] = []
        const browser = browseNodes((nodes) => seen.push(nodes), mdns)
        mdns.up!({ name: "Office PC", port: 4567, addresses: ["fe80::2", "192.168.1.20"], txt: { v: "1", dev: "abc" } })
        mdns.up!({ name: "Office PC", port: 4567, addresses: ["192.168.1.20"], txt: { v: "1", dev: "abc" } })
        mdns.up!({ name: "No address", port: 4567 })
        mdns.up!({ name: "Bad port", port: 0, addresses: ["192.168.1.21"] })
        expect(seen).toHaveLength(2)
        expect(seen[1]).toEqual([{ name: "Office PC", host: "192.168.1.20", port: 4567, officeDeviceId: "abc" }])
        browser.stop()
        expect(mdns.browsing).toBe(false)
    })
})
