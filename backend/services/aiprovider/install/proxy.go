package install

import (
	"net/http"

	"github.com/fanlv/quartet/backend/pkg/httputil"
)

func httpClientForEnv(env map[string]string, checkRedirect func(*http.Request, []*http.Request) error) *http.Client {
	client := httputil.AIProviderProxyFromEnv(env).Client()
	client.CheckRedirect = checkRedirect
	return client
}
