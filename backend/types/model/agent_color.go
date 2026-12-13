package model

import (
	"fmt"
	"math/rand/v2"
)

// RandomAgentColor returns a hex string (#rrggbb) with a random hue and
// pinned saturation/lightness so every Agent sits in a visually consistent
// band while still being distinct from its neighbours.
func RandomAgentColor() string {
	return hslToHex(rand.IntN(360), 70, 55)
}

func hslToHex(h, s, l int) string {
	sf := float64(s) / 100
	lf := float64(l) / 100
	a := sf * min(lf, 1-lf)
	k := func(n float64) float64 {
		v := n + float64(h)/30
		return v - 12*float64(int(v)/12)
	}
	f := func(n float64) int {
		x := k(n)
		m := max(-1.0, min(x-3, min(9-x, 1)))
		return int(255*(lf-a*m) + 0.5)
	}
	return fmt.Sprintf("#%02x%02x%02x", f(0), f(8), f(4))
}
