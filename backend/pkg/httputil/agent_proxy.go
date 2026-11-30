package httputil

import (
	"net/http"
	"net/url"

	"golang.org/x/net/http/httpproxy"
)

// AgentProxyConfig resolves the standard Agent variables for requests made by
// the backend and for commands that perform their own network requests.
type AgentProxyConfig struct {
	HTTP, HTTPS, Bypass string
}

func AgentProxyFromEnv(env map[string]string) AgentProxyConfig {
	config := AgentProxyConfig{
		HTTP:   proxyValue(env, "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"),
		HTTPS:  proxyValue(env, "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"),
		Bypass: proxyValue(env, "no_proxy", "NO_PROXY"),
	}
	if config.HTTPS == "" {
		config.HTTPS = config.HTTP
	}
	return config
}

func proxyValue(env map[string]string, names ...string) string {
	for _, name := range names {
		if value := env[name]; value != "" {
			return value
		}
	}
	return ""
}

func (config AgentProxyConfig) ProxyFunc() func(*http.Request) (*url.URL, error) {
	if config.HTTP == "" && config.HTTPS == "" {
		return nil
	}
	rules := (&httpproxy.Config{
		HTTPProxy: config.HTTP, HTTPSProxy: config.HTTPS, NoProxy: config.Bypass,
	}).ProxyFunc()
	return func(request *http.Request) (*url.URL, error) {
		return rules(request.URL)
	}
}

func (config AgentProxyConfig) Client() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if proxy := config.ProxyFunc(); proxy != nil {
		transport.Proxy = proxy
	}
	return &http.Client{Transport: transport}
}

func (config AgentProxyConfig) Env() map[string]string {
	env := make(map[string]string)
	if config.HTTP != "" {
		env["http_proxy"], env["HTTP_PROXY"] = config.HTTP, config.HTTP
	}
	if config.HTTPS != "" {
		env["https_proxy"], env["HTTPS_PROXY"] = config.HTTPS, config.HTTPS
	}
	if config.Bypass != "" {
		env["no_proxy"], env["NO_PROXY"] = config.Bypass, config.Bypass
	}
	return env
}
