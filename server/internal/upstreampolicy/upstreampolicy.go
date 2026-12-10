// Package upstreampolicy holds the address classes shared by the control plane
// and the store's transaction-level invariant checks.
package upstreampolicy

import (
	"net"
	"net/url"
	"strings"
)

// PublicIP reports whether ip is a globally routable unicast address.
func PublicIP(ip net.IP) bool {
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
		return false
	}
	for _, s := range []string{"100.64.0.0/10", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4", "2001:db8::/32"} {
		_, n, _ := net.ParseCIDR(s)
		if n.Contains(ip) {
			return false
		}
	}
	return true
}

// BlockedInsecureIP is the address class the relaxed policy still refuses:
// link-local (including the cloud metadata endpoint), CGNAT (including
// 100.100.100.200), unspecified, multicast and broadcast. Private, loopback and
// IPv6 ULA targets are the point of the relaxed policy.
func BlockedInsecureIP(ip net.IP) bool {
	if ip == nil || ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalUnicast() || ip.Equal(net.IPv4bcast) {
		return true
	}
	_, cgnat, _ := net.ParseCIDR("100.64.0.0/10")
	return cgnat.Contains(ip)
}

// BlockedStrictHost rejects LAN and metadata aliases that would bypass the
// strict address policy without a DNS lookup.
func BlockedStrictHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	return h == "localhost" || strings.HasSuffix(h, ".localhost") || strings.HasSuffix(h, ".local") || h == "metadata.google.internal"
}

// BlockedRelaxedHost keeps cloud metadata aliases unreachable even when the
// administrator relaxes the policy. localhost and .local are ordinary LAN
// targets and stay available.
func BlockedRelaxedHost(host string) bool {
	return strings.ToLower(strings.TrimSuffix(host, ".")) == "metadata.google.internal"
}

// StrictBaseURLConflict reports why an upstream cannot use the strict policy
// and, when DNS decides the answer, the hostname to resolve.
func StrictBaseURLConflict(raw string) (string, string) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return "invalid URL", ""
	}
	if u.Scheme != "https" {
		return "must use https", ""
	}
	host := u.Hostname()
	if ip := net.ParseIP(host); ip != nil {
		if !PublicIP(ip) {
			return "uses a non-public address", ""
		}
		return "", ""
	}
	if BlockedStrictHost(host) {
		return "uses a blocked hostname", ""
	}
	return "", host
}
