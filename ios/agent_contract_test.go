package ios

import (
	"strings"
	"testing"
)

func TestAgentDefaultsUseVersionedPatchWithoutPreflightGet(t *testing.T) {
	models := iosSource(t, "Quartet/Core/Models/APIModels.swift")
	client := iosSource(t, "Quartet/Core/Networking/APIClient.swift")
	appModel := iosSource(t, "Quartet/App/AppModel.swift")

	for _, contract := range []string{
		"var version: UInt64",
		"let expectedVersion: UInt64",
		"let defaultAIProvider: String",
		"let defaultModel: String",
	} {
		if !strings.Contains(models, contract) {
			t.Fatalf("agent versioned patch DTO missing %q", contract)
		}
	}
	requestStart := strings.Index(models, "struct UpdateAgentRequest")
	requestEnd := strings.Index(models[requestStart:], "struct AIProviderSummary")
	if requestStart < 0 || requestEnd < 0 {
		t.Fatal("cannot locate UpdateAgentRequest source")
	}
	requestBody := models[requestStart : requestStart+requestEnd]
	for _, forbidden := range []string{"let title:", "let description:", "let workdir:"} {
		if strings.Contains(requestBody, forbidden) {
			t.Fatalf("defaults patch must not include unrelated field %q", forbidden)
		}
	}
	updateStart := strings.Index(client, "func updateAgentDefaults")
	updateEnd := strings.Index(client[updateStart:], "func aiProviders()")
	if updateStart < 0 || updateEnd < 0 {
		t.Fatal("cannot locate updateAgentDefaults implementation")
	}
	updateBody := client[updateStart : updateStart+updateEnd]
	for _, contract := range []string{
		`method: "PATCH"`,
		"expectedVersion: agent.version",
	} {
		if !strings.Contains(updateBody, contract) {
			t.Fatalf("agent defaults request missing %q", contract)
		}
	}
	if strings.Contains(updateBody, `request(path: "api/v1/agent/\(agent.id)")`) {
		t.Fatal("agent defaults update must not perform a preflight GET")
	}
	if !strings.Contains(appModel, "updateAgentDefaults(") || !strings.Contains(appModel, "agents[index] = saved") {
		t.Fatal("AppModel must commit the server-returned agent and version")
	}
	for _, contract := range []string{
		"candidate.available",
		"available.models?.availableModels.contains",
		"defaultAIProvider: canonicalAIProvider",
		"defaultModel: validModel",
	} {
		if !strings.Contains(appModel, contract) {
			t.Fatalf("agent defaults validation missing %q", contract)
		}
	}
}
