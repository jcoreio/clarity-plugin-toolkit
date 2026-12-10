import dns from 'node:dns/promises'
import net from 'node:net'
import os from 'node:os'

const localRanges = new net.BlockList()
localRanges.addSubnet('127.0.0.0', 8, 'ipv4') // loopback
localRanges.addAddress('0.0.0.0', 'ipv4')
localRanges.addAddress('::1', 'ipv6') // loopback
localRanges.addAddress('::', 'ipv6')

export async function isHostThisMachine(hostname: string): Promise<boolean> {
  hostname = hostname.replace(/^\[(.*)\]$/, '$1') // strip IPv6 brackets
  let addresses: { address: string; family: number }[]
  try {
    const family = net.isIP(hostname)
    addresses =
      family ?
        [{ address: hostname, family }]
      : await dns.lookup(hostname, { all: true })
  } catch {
    return false // unresolvable: treat as not local, so the warning still shows
  }
  const interfaceAddrs = new Set(
    Object.values(os.networkInterfaces())
      .flat()
      .map((i) => i?.address)
  )
  return (
    addresses.length > 0 &&
    addresses.every(
      ({ address, family }) =>
        interfaceAddrs.has(address) ||
        localRanges.check(address, family === 6 ? 'ipv6' : 'ipv4')
    )
  )
}
