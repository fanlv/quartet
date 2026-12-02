package model

import "time"

type AgentProxySummary struct {
	Status   string `json:"status"`
	Enabled  bool   `json:"enabled"`
	Source   string `json:"source,omitempty"`
	Address  string `json:"address,omitempty"`
	NodeName string `json:"node_name,omitempty"`
	Error    string `json:"error,omitempty"`
}

type AgentProxyBinding struct {
	AgentProxySummary
	Code      int  `json:"code"`
	Bound     bool `json:"bound"`
	BypassAll bool `json:"bypass_all"`
}

type AgentProxyNodeStatus struct {
	ID       string          `json:"id"`
	Name     string          `json:"name"`
	Protocol string          `json:"protocol"`
	Selected bool            `json:"selected"`
	Test     *AgentProxyTest `json:"test,omitempty"`
}

type AgentProxyTest struct {
	At      time.Time `json:"at"`
	DelayMS int       `json:"delay_ms"`
	Error   string    `json:"error,omitempty"`
}

type AgentProxySubscriptionStatus struct {
	ID        string                       `json:"id"`
	Name      string                       `json:"name"`
	UpdatedAt time.Time                    `json:"updated_at"`
	Quota     *AgentProxySubscriptionQuota `json:"quota,omitempty"`
	Nodes     []AgentProxyNodeStatus       `json:"nodes"`
	Issues    []string                     `json:"issues,omitempty"`
	Changes   AgentProxyChanges            `json:"changes"`
	Error     string                       `json:"error,omitempty"`
}

type AgentProxySubscriptionQuota struct {
	RemainingBytes int64     `json:"remaining_bytes"`
	TotalBytes     int64     `json:"total_bytes"`
	ExpiresAt      *int64    `json:"expires_at,omitempty"` // Unix seconds, or zero if explicitly non-expiring.
	UpdatedAt      time.Time `json:"updated_at"`
}

type AgentProxyChanges struct {
	Added   int `json:"added"`
	Updated int `json:"updated"`
	Removed int `json:"removed"`
}

type AgentProxyOperation struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Phase     string `json:"phase"`
	Completed int    `json:"completed"`
	Total     int    `json:"total"`
	CanCancel bool   `json:"can_cancel,omitempty"`
	Cancelled bool   `json:"cancelled,omitempty"`
	Error     string `json:"error,omitempty"`
}

type AgentProxyStatus struct {
	AgentProxySummary
	Code              int                            `json:"code"`
	Version           string                         `json:"version,omitempty"`
	AvailableVersion  string                         `json:"available_version,omitempty"`
	SelectionOutdated bool                           `json:"selection_outdated"`
	Subscriptions     []AgentProxySubscriptionStatus `json:"subscriptions"`
	Operation         *AgentProxyOperation           `json:"operation,omitempty"`
	Warp              *AgentProxyWarpStatus          `json:"warp,omitempty"`
}

type AgentProxyWarpStatus struct {
	Port               int    `json:"port"`
	Manager            bool   `json:"manager"`
	ManagerNeedsUpdate bool   `json:"manager_needs_update,omitempty"`
	CanAuthorize       bool   `json:"can_authorize,omitempty"`
	Version            string `json:"version,omitempty"`
	Registered         bool   `json:"registered"`
	Connected          bool   `json:"connected"`
	LocalProxy         bool   `json:"local_proxy"`
	LocalProxyPort     int    `json:"local_proxy_port,omitempty"`
	Account            string `json:"account,omitempty"`
	LoginPending       bool   `json:"login_pending,omitempty"`
	LoginURL           string `json:"login_url,omitempty"`
	LatencyMS          *int   `json:"latency_ms,omitempty"`
	Error              string `json:"error,omitempty"`
}
