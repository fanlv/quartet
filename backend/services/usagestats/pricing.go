package usagestats

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	modelPricingURL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
	modelPricingAPI = "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main"
)

type modelRate struct {
	Provider   string   `json:"litellm_provider"`
	Input      *float64 `json:"input_cost_per_token"`
	Output     *float64 `json:"output_cost_per_token"`
	CacheRead  *float64 `json:"cache_read_input_token_cost"`
	CacheWrite *float64 `json:"cache_creation_input_token_cost"`
}

type modelRates map[string]modelRate

type pricingCatalog struct {
	mu         sync.Mutex
	rates      modelRates
	retryAfter time.Time
	err        error
}

func (s *pricingCatalog) load(ctx context.Context) (modelRates, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Now().Before(s.retryAfter) {
		return s.rates, s.err
	}
	rates, err := fetchModelRates(ctx, modelPricingURL, "application/json")
	if err != nil && ctx.Err() == nil {
		backup, backupErr := fetchModelRates(ctx, modelPricingAPI, "application/vnd.github.raw+json")
		if backupErr == nil {
			rates, err = backup, nil
		} else {
			err = errors.Join(err, backupErr)
		}
	}
	if ctx.Err() != nil {
		return s.rates, err
	}
	s.err = err
	if err != nil {
		s.retryAfter = time.Now().Add(time.Minute)
		return s.rates, err
	}
	s.rates = rates
	s.retryAfter = time.Now().Add(24 * time.Hour)
	return rates, nil
}

func fetchModelRates(ctx context.Context, url, accept string) (modelRates, error) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", accept)
	reply, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer reply.Body.Close()
	if reply.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: %s", url, reply.Status)
	}
	var rates modelRates
	if err := json.NewDecoder(io.LimitReader(reply.Body, 32<<20)).Decode(&rates); err != nil {
		return nil, fmt.Errorf("decode model prices from %s: %w", url, err)
	}
	if len(rates) == 0 {
		return nil, errors.New("model price list is empty: " + url)
	}
	return rates, nil
}

func (rates modelRates) price(aiProviderID, modelID string, usage UsageBreakdown, reportedUSD float64) *UsageCost {
	cost := rates.estimate(aiProviderID, modelID, usage)
	if reportedUSD <= 0 {
		return cost
	}
	if cost == nil {
		return &UsageCost{Total: reportedUSD, PricedTokens: usage.total()}
	}
	if cost.Total > 0 {
		factor := reportedUSD / cost.Total
		cost.Input *= factor
		cost.CacheRead *= factor
		cost.CacheWrite *= factor
		cost.Output *= factor
	}
	cost.Total = reportedUSD
	return cost
}

func (rates modelRates) estimate(aiProviderID, modelID string, usage UsageBreakdown) *UsageCost {
	modelID, _, _ = strings.Cut(strings.ToLower(strings.TrimSpace(modelID)), "[")
	prefix, name, qualified := strings.Cut(modelID, "/")
	if aiProviderID == "opencode" && (prefix == "opencode" || prefix == "opencode-go") && strings.HasSuffix(name, "-free") {
		return &UsageCost{CacheSavings: new(float64), PricedTokens: usage.total()}
	}
	if prefix == "opencode-go" {
		modelID = "opencode_go/" + name
	}
	rate, found := rates[modelID]
	if !found && qualified {
		// First-party route IDs may be qualified in an AI Provider but bare in
		// the catalog. Match the catalog provider before dropping a prefix.
		if alias, ok := rates[name]; ok && alias.Provider == prefix {
			rate = alias
		}
	} else if !found {
		switch aiProviderID {
		case "codex":
			rate = rates["openai/"+modelID]
		case "claude":
			rate = rates["anthropic/"+modelID]
		}
	}
	if rate.Input == nil || rate.Output == nil || *rate.Input < 0 || *rate.Output < 0 {
		return nil
	}
	read, write := *rate.Input, *rate.Input
	if rate.CacheRead != nil && *rate.CacheRead >= 0 {
		read = *rate.CacheRead
	}
	if rate.CacheWrite != nil && *rate.CacheWrite >= 0 {
		write = *rate.CacheWrite
	}
	savings := float64(usage.CacheRead) * (*rate.Input - read)
	out := &UsageCost{
		Input:        float64(usage.Input) * *rate.Input,
		CacheRead:    float64(usage.CacheRead) * read,
		CacheWrite:   float64(usage.CacheWrite) * write,
		Output:       float64(usage.Output) * *rate.Output,
		CacheSavings: &savings,
		PricedTokens: usage.total(),
	}
	out.Total = out.Input + out.CacheRead + out.CacheWrite + out.Output
	return out
}
