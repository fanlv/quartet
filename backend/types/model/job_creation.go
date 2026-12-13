package model

import (
	"crypto/sha256"
	"encoding/hex"
)

func InteractiveJobCreationFingerprint(req *CreateJobRequest) ([]byte, error) {
	return MarshalProviderFingerprint(struct {
		ModelID         string  `json:"modelId"`
		AIProviderType  string  `json:"aiProviderType"`
		ACPMode         string  `json:"acpMode"`
		ACPThoughtLevel string  `json:"acpThoughtLevel"`
		Mode            JobMode `json:"mode"`
		Workdir         string  `json:"workdir"`
		AgentID         string  `json:"agentId"`
		GroupChat       bool    `json:"groupChat,omitempty"`
	}{req.ModelID, req.AIProviderType, req.ACPMode, req.ACPThoughtLevel, req.Mode, req.Workdir, req.AgentID, req.GroupChat})
}

func InteractiveJobCreationHash(req *CreateJobRequest) (string, error) {
	data, err := InteractiveJobCreationFingerprint(req)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:]), nil
}
