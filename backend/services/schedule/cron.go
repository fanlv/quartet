package schedule

import (
	"fmt"
	"strconv"
	"strings"
)

func fieldMatches(field string, value, min, max int) bool {
	for _, part := range strings.Split(field, ",") {
		if matchPart(part, value, min, max) {
			return true
		}
	}
	return false
}

func matchPart(part string, value, min, max int) bool {
	// Handle step: */5, 1-10/2, etc.
	step := 1
	if idx := strings.Index(part, "/"); idx >= 0 {
		s, err := strconv.Atoi(part[idx+1:])
		if err != nil || s <= 0 {
			return false
		}
		step = s
		part = part[:idx]
	}

	// Handle range: 1-5
	if idx := strings.Index(part, "-"); idx >= 0 {
		lo, err1 := strconv.Atoi(part[:idx])
		hi, err2 := strconv.Atoi(part[idx+1:])
		if err1 != nil || err2 != nil {
			return false
		}
		if value < lo || value > hi {
			return false
		}
		return (value-lo)%step == 0
	}

	// Wildcard
	if part == "*" {
		return (value-min)%step == 0
	}

	// Exact value
	v, err := strconv.Atoi(part)
	if err != nil {
		return false
	}
	return v == value
}

// ValidateCronExpr checks if a cron expression is syntactically valid.
func ValidateCronExpr(expr string) error {
	fields := strings.Fields(expr)
	if len(fields) != 5 {
		return fmt.Errorf("cron expression must have exactly 5 fields, got %d", len(fields))
	}
	names := []string{"minute", "hour", "day-of-month", "month", "day-of-week"}
	ranges := [][2]int{{0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 6}}
	for i, field := range fields {
		if err := validateCronField(field, names[i], ranges[i][0], ranges[i][1]); err != nil {
			return err
		}
	}
	return nil
}

func validateCronField(field, name string, min, max int) error {
	for _, part := range strings.Split(field, ",") {
		raw := part
		// Strip step suffix
		if idx := strings.Index(part, "/"); idx >= 0 {
			s, err := strconv.Atoi(part[idx+1:])
			if err != nil || s <= 0 {
				return fmt.Errorf("invalid step in %s field: %s", name, raw)
			}
			part = part[:idx]
		}
		if part == "*" {
			continue
		}
		if idx := strings.Index(part, "-"); idx >= 0 {
			lo, err1 := strconv.Atoi(part[:idx])
			hi, err2 := strconv.Atoi(part[idx+1:])
			if err1 != nil || err2 != nil || lo < min || hi > max || lo > hi {
				return fmt.Errorf("invalid range in %s field: %s", name, raw)
			}
			continue
		}
		v, err := strconv.Atoi(part)
		if err != nil || v < min || v > max {
			return fmt.Errorf("invalid value in %s field: %s (must be %d-%d)", name, raw, min, max)
		}
	}
	return nil
}
