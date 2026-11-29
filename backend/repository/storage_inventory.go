package repository

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/fanlv/quartet/backend/types/model"
	"github.com/fanlv/quartet/backend/types/path"
)

func LoadStorageInventory() (model.StorageInventory, error) {
	var inventory model.StorageInventory
	file, err := path.StorageInventoryCacheFile()
	if err != nil {
		return inventory, err
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return inventory, err
	}
	if err := json.Unmarshal(data, &inventory); err != nil {
		return model.StorageInventory{}, fmt.Errorf("decode storage inventory %q: %w", file, err)
	}
	return inventory, nil
}

func SaveStorageInventory(inventory model.StorageInventory) error {
	file, err := path.StorageInventoryCacheFile()
	if err != nil {
		return err
	}
	data, err := json.Marshal(inventory)
	if err != nil {
		return fmt.Errorf("encode storage inventory: %w", err)
	}
	return AtomicWriteFile(file, data, 0o600)
}
