package usage

import (
	"io"
	"net/http"
	"time"

	"github.com/fanlv/quartet/backend/pkg/httputil"
)

// maxUsageBody caps how much of a usage response we read into memory. These
// responses are small JSON documents; the cap guards against a proxy error
// page or a misrouted response streaming without bound.
const maxUsageBody = 1 << 20 // 1 MiB

// proxyTransport keeps the existing direct transport for AI Providers that have no
// explicit proxy. A configured proxy honors the AI Provider's bypass list.
func proxyTransport(env map[string]string) *http.Transport {
	return &http.Transport{Proxy: httputil.AIProviderProxyFromEnv(env).ProxyFunc()}
}

func usageClientForEnv(env map[string]string) *http.Client {
	client := httputil.AIProviderProxyFromEnv(env).Client()
	client.Timeout = 25 * time.Second
	return client
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func readAllLimited(resp *http.Response) ([]byte, error) {
	return io.ReadAll(io.LimitReader(resp.Body, maxUsageBody))
}
