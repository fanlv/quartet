package aiproviderproxy

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/fanlv/quartet/backend/repository"
	"github.com/fanlv/quartet/backend/types/model"
	"github.com/google/uuid"
)

func (s *Service) add(ctx context.Context, action Action) error {
	s.mu.Lock()
	exists := slices.ContainsFunc(s.state.Subscriptions, func(sub repository.AIProviderProxySubscription) bool {
		return sub.URL == action.URL
	})
	s.mu.Unlock()
	if exists {
		return errors.New("subscription URL is already configured")
	}
	data, quotaHeader, err := downloadSubscription(ctx, action.URL)
	if err != nil {
		return err
	}
	nodes, issues, err := parseNodes(data)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkNodeBudgetLocked("", len(nodes)); err != nil {
		return err
	}
	next := s.state
	updatedAt := time.Now()
	next.Subscriptions = append(slices.Clone(next.Subscriptions), repository.AIProviderProxySubscription{
		ID: uuid.NewString(), Name: action.Name, URL: action.URL, UpdatedAt: updatedAt,
		Quota: parseSubscriptionQuota(quotaHeader, updatedAt),
		Nodes: nodes, Issues: issues, Changes: model.AIProviderProxyChanges{Added: len(nodes)},
	})
	return s.saveLocked(next)
}

func (s *Service) checkNodeBudgetLocked(replacingID string, count int) error {
	for _, subscription := range s.state.Subscriptions {
		if subscription.ID != replacingID {
			count += len(subscription.Nodes)
		}
	}
	if count > maxSubscriptionNodes {
		return fmt.Errorf("total node count %d exceeds the backend limit of %d", count, maxSubscriptionNodes)
	}
	return nil
}

func (s *Service) refresh(ctx context.Context, id string) error {
	s.mu.Lock()
	subscriptions := slices.Clone(s.state.Subscriptions)
	s.mu.Unlock()
	if id != "" {
		subscriptions = slices.DeleteFunc(subscriptions, func(sub repository.AIProviderProxySubscription) bool {
			return sub.ID != id
		})
	}
	if len(subscriptions) == 0 {
		return errors.New("no subscription to update")
	}
	var result error
	for index, sub := range subscriptions {
		if err := ctx.Err(); err != nil {
			return errors.Join(result, err)
		}
		s.progress("refreshing", index, len(subscriptions))
		result = errors.Join(result, s.refreshOne(ctx, sub))
		s.progress("refreshing", index+1, len(subscriptions))
	}
	return result
}

func (s *Service) refreshOne(ctx context.Context, previous repository.AIProviderProxySubscription) error {
	data, quotaHeader, err := downloadSubscription(ctx, previous.URL)
	var nodes []repository.AIProviderProxyNode
	var issues []string
	if err == nil {
		nodes, issues, err = parseNodes(data)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	index := s.subscriptionIndexLocked(previous.ID)
	if index < 0 {
		return nil // A deleted subscription must not be recreated by a late refresh.
	}
	if err == nil {
		err = s.checkNodeBudgetLocked(previous.ID, len(nodes))
	}
	next := s.state
	next.Subscriptions = slices.Clone(next.Subscriptions)
	row := &next.Subscriptions[index]
	if err != nil {
		row.Error = err.Error()
	} else {
		row.Changes = replaceNodes(row.Nodes, nodes)
		row.Nodes, row.Issues, row.UpdatedAt, row.Error = nodes, issues, time.Now(), ""
		if quota := parseSubscriptionQuota(quotaHeader, row.UpdatedAt); quota != nil {
			row.Quota = quota
		}
	}
	if saveErr := s.saveLocked(next); saveErr != nil {
		err = errors.Join(err, saveErr)
	}
	if err != nil {
		return fmt.Errorf("update subscription %q: %w", previous.Name, err)
	}
	return nil
}

type testTarget struct {
	subscriptionID string
	node           repository.AIProviderProxyNode
}

func (s *Service) test(ctx context.Context, action Action) error {
	s.mu.Lock()
	version := s.state.Version
	var targets []testTarget
	for _, sub := range s.state.Subscriptions {
		if action.SubscriptionID != "" && action.SubscriptionID != sub.ID {
			continue
		}
		for _, node := range sub.Nodes {
			if action.NodeID == "" || action.NodeID == node.ID {
				targets = append(targets, testTarget{sub.ID, node})
			}
		}
	}
	s.mu.Unlock()
	if version == "" {
		return errors.New("install Mihomo before testing nodes")
	}
	if len(targets) == 0 {
		return errors.New("no nodes to test")
	}
	s.progress("testing", 0, len(targets))
	queue := make(chan testTarget, len(targets))
	for _, target := range targets {
		queue <- target
	}
	close(queue)
	var workers sync.WaitGroup
	for range min(4, len(targets)) {
		workers.Go(func() {
			for target := range queue {
				if ctx.Err() != nil {
					return
				}
				core, err := s.startProcess(ctx, version, &target.node)
				var delay int
				if err == nil {
					delay, err = probeCore(ctx, core)
					core.close()
				}
				s.recordTest(target.subscriptionID, target.node, makeTest(delay, err))
				s.mu.Lock()
				s.operation.Completed++
				s.mu.Unlock()
			}
		})
	}
	workers.Wait()
	s.mu.Lock()
	defer s.mu.Unlock()
	return errors.Join(ctx.Err(), s.repo.Save(s.state))
}

func makeTest(delay int, err error) *model.AIProviderProxyTest {
	result := &model.AIProviderProxyTest{At: time.Now(), DelayMS: delay}
	if err != nil {
		result.Error = err.Error()
	}
	return result
}

func (s *Service) recordTest(subscriptionID string, node repository.AIProviderProxyNode, test *model.AIProviderProxyTest) {
	s.mu.Lock()
	defer s.mu.Unlock()
	index := s.subscriptionIndexLocked(subscriptionID)
	if index < 0 {
		return
	}
	nodes := s.state.Subscriptions[index].Nodes
	for i := range nodes {
		if nodes[i].ID == node.ID && nodes[i].Revision == node.Revision {
			nodes[i].Test = test
			return
		}
	}
}

// ApplyEnv overlays the bound proxy on the settings copy used by an AI Provider
// process or request. The stored manual settings remain available on unbind.
func ApplyEnv(configured map[string]string, address string) map[string]string {
	if configured == nil {
		configured = make(map[string]string)
	}
	for _, key := range []string{"http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"} {
		configured[key] = address
	}
	bypass := BypassList(configured)
	configured["no_proxy"], configured["NO_PROXY"] = bypass, bypass
	return configured
}

func BypassList(configured map[string]string) string {
	var entries []string
	for _, list := range []string{"localhost,127.0.0.1,::1", configured["no_proxy"], configured["NO_PROXY"]} {
		for _, value := range strings.FieldsFunc(list, func(r rune) bool {
			return r == ',' || r == ' ' || r == '\t' || r == '\n'
		}) {
			if !slices.Contains(entries, value) {
				entries = append(entries, value)
			}
		}
	}
	return strings.Join(entries, ",")
}
