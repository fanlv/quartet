package schedule

import (
	"testing"
	"time"

	"github.com/fanlv/quartet/backend/types/model"
)

func TestNextTimerTimeCronMatches(t *testing.T) {
	tests := []struct {
		name   string
		expr   string
		time   time.Time
		expect bool
	}{
		// Wildcard
		{"every minute", "* * * * *", time.Date(2026, 4, 11, 10, 30, 0, 0, time.Local), true},

		// Exact values
		{"exact minute match", "30 * * * *", time.Date(2026, 4, 11, 10, 30, 0, 0, time.Local), true},
		{"exact minute no match", "15 * * * *", time.Date(2026, 4, 11, 10, 30, 0, 0, time.Local), false},
		{"exact hour match", "0 9 * * *", time.Date(2026, 4, 11, 9, 0, 0, 0, time.Local), true},
		{"exact hour no match", "0 9 * * *", time.Date(2026, 4, 11, 10, 0, 0, 0, time.Local), false},
		{"exact day match", "0 0 15 * *", time.Date(2026, 4, 15, 0, 0, 0, 0, time.Local), true},
		{"exact month match", "0 0 1 6 *", time.Date(2026, 6, 1, 0, 0, 0, 0, time.Local), true},

		// Step
		{"step */5 match at 0", "*/5 * * * *", time.Date(2026, 4, 11, 10, 0, 0, 0, time.Local), true},
		{"step */5 match at 15", "*/5 * * * *", time.Date(2026, 4, 11, 10, 15, 0, 0, time.Local), true},
		{"step */5 no match at 13", "*/5 * * * *", time.Date(2026, 4, 11, 10, 13, 0, 0, time.Local), false},
		{"step */15 match at 45", "*/15 * * * *", time.Date(2026, 4, 11, 10, 45, 0, 0, time.Local), true},

		// Range
		{"range 1-5 match", "* * 1-5 * *", time.Date(2026, 4, 3, 10, 0, 0, 0, time.Local), true},
		{"range 1-5 no match", "* * 1-5 * *", time.Date(2026, 4, 6, 10, 0, 0, 0, time.Local), false},
		{"range boundary low", "* * 1-5 * *", time.Date(2026, 4, 1, 10, 0, 0, 0, time.Local), true},
		{"range boundary high", "* * 1-5 * *", time.Date(2026, 4, 5, 10, 0, 0, 0, time.Local), true},

		// Range with step
		{"range+step 1-10/3 match at 1", "1-10/3 * * * *", time.Date(2026, 4, 11, 10, 1, 0, 0, time.Local), true},
		{"range+step 1-10/3 match at 4", "1-10/3 * * * *", time.Date(2026, 4, 11, 10, 4, 0, 0, time.Local), true},
		{"range+step 1-10/3 match at 7", "1-10/3 * * * *", time.Date(2026, 4, 11, 10, 7, 0, 0, time.Local), true},
		{"range+step 1-10/3 no match at 2", "1-10/3 * * * *", time.Date(2026, 4, 11, 10, 2, 0, 0, time.Local), false},
		{"range+step 1-10/3 no match at 11", "1-10/3 * * * *", time.Date(2026, 4, 11, 10, 11, 0, 0, time.Local), false},

		// Comma list
		{"comma 0,15,30,45 match", "0,15,30,45 * * * *", time.Date(2026, 4, 11, 10, 15, 0, 0, time.Local), true},
		{"comma 0,15,30,45 no match", "0,15,30,45 * * * *", time.Date(2026, 4, 11, 10, 20, 0, 0, time.Local), false},

		// Day of week (0=Sunday)
		{"weekday monday=1", "0 9 * * 1", time.Date(2026, 4, 13, 9, 0, 0, 0, time.Local), true},        // April 13, 2026 is Monday
		{"weekday sunday=0", "0 9 * * 0", time.Date(2026, 4, 12, 9, 0, 0, 0, time.Local), true},        // April 12, 2026 is Sunday
		{"weekday wrong day", "0 9 * * 1", time.Date(2026, 4, 12, 9, 0, 0, 0, time.Local), false},      // Sunday != Monday
		{"weekdays 1-5", "0 9 * * 1-5", time.Date(2026, 4, 14, 9, 0, 0, 0, time.Local), true},          // Tuesday
		{"weekdays 1-5 weekend", "0 9 * * 1-5", time.Date(2026, 4, 12, 9, 0, 0, 0, time.Local), false}, // Sunday

		// All fields combined
		{"full match", "30 14 11 4 *", time.Date(2026, 4, 11, 14, 30, 0, 0, time.Local), true},
		{"full no match minute", "30 14 11 4 *", time.Date(2026, 4, 11, 14, 31, 0, 0, time.Local), false},

		// Invalid expressions
		{"invalid 6 fields", "* * * * * *", time.Date(2026, 4, 11, 10, 0, 0, 0, time.Local), false},
		{"invalid 4 fields", "* * * *", time.Date(2026, 4, 11, 10, 0, 0, 0, time.Local), false},
		{"empty", "", time.Date(2026, 4, 11, 10, 0, 0, 0, time.Local), false},
		{"invalid value", "abc * * * *", time.Date(2026, 4, 11, 10, 0, 0, 0, time.Local), false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			task := &model.ScheduledTask{
				CronExpr:  tt.expr,
				TimerSpec: model.TimerSpec{EndDate: tt.time.Format(time.DateOnly)},
			}
			next := nextTimerTime(task, tt.time.Add(-time.Minute))
			got := next != nil && next.Equal(tt.time)
			if got != tt.expect {
				t.Errorf("matches cron %q at %v = %v, want %v", tt.expr, tt.time, got, tt.expect)
			}
		})
	}
}

func TestNextTimerTimeCron(t *testing.T) {
	tests := []struct {
		name   string
		expr   string
		after  time.Time
		expect time.Time
	}{
		{
			"every minute",
			"* * * * *",
			time.Date(2026, 4, 11, 10, 30, 0, 0, time.Local),
			time.Date(2026, 4, 11, 10, 31, 0, 0, time.Local),
		},
		{
			"next hour",
			"0 * * * *",
			time.Date(2026, 4, 11, 10, 30, 0, 0, time.Local),
			time.Date(2026, 4, 11, 11, 0, 0, 0, time.Local),
		},
		{
			"next day at 9am",
			"0 9 * * *",
			time.Date(2026, 4, 11, 10, 0, 0, 0, time.Local),
			time.Date(2026, 4, 12, 9, 0, 0, 0, time.Local),
		},
		{
			"same minute advances",
			"30 10 * * *",
			time.Date(2026, 4, 11, 10, 30, 0, 0, time.Local),
			// After is truncated to minute + 1 min, so the earliest match is the next day
			time.Date(2026, 4, 12, 10, 30, 0, 0, time.Local),
		},
		{
			"specific date",
			"0 0 25 12 *",
			time.Date(2026, 4, 11, 0, 0, 0, 0, time.Local),
			time.Date(2026, 12, 25, 0, 0, 0, 0, time.Local),
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := nextTimerTime(&model.ScheduledTask{CronExpr: tt.expr}, tt.after)
			if got == nil {
				t.Fatalf("nextTimerTime(%q, %v) = nil, want %v", tt.expr, tt.after, tt.expect)
			}
			if !got.Equal(tt.expect) {
				t.Errorf("nextTimerTime(%q, %v) = %v, want %v", tt.expr, tt.after, *got, tt.expect)
			}
		})
	}
}

func TestValidateCronExpr(t *testing.T) {
	tests := []struct {
		name    string
		expr    string
		wantErr bool
	}{
		{"valid every minute", "* * * * *", false},
		{"valid specific", "30 14 1 6 3", false},
		{"valid step", "*/5 * * * *", false},
		{"valid range", "0 9-17 * * 1-5", false},
		{"valid comma", "0,15,30,45 * * * *", false},
		{"valid range+step", "0-30/5 * * * *", false},

		// Invalid
		{"too few fields", "* * * *", true},
		{"too many fields", "* * * * * *", true},
		{"minute out of range", "60 * * * *", true},
		{"hour out of range", "0 24 * * *", true},
		{"day out of range", "0 0 32 * *", true},
		{"month out of range", "0 0 * 13 *", true},
		{"dow out of range", "0 0 * * 7", true},
		{"invalid step", "*/0 * * * *", true},
		{"invalid range reversed", "0 17-9 * * *", true},
		{"non-numeric", "abc * * * *", true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := ValidateCronExpr(tt.expr)
			if (err != nil) != tt.wantErr {
				t.Errorf("ValidateCronExpr(%q) error = %v, wantErr %v", tt.expr, err, tt.wantErr)
			}
		})
	}
}
