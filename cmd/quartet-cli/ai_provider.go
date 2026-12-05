package main

import (
	"context"
	"flag"
	"fmt"
	"os"
)

const aiProviderUsage = `quartet-cli ai-provider — ACP provider helpers (read-only)

Usage:
  quartet-cli ai-provider <command> [flags]

Commands:
  list       List installed ACP AI providers with their available models/modes

Run "quartet-cli ai-provider <command> -h" for command-specific flags.
`

// runAIProviderGroup dispatches the `ai-provider` group's subcommands.
func runAIProviderGroup(args []string) error {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, aiProviderUsage)
		return errUsage
	}
	cmd := args[0]
	rest := args[1:]
	switch cmd {
	case "list", "ls":
		return cmdAIProviderList(rest)
	case "-h", "--help", "help":
		fmt.Print(aiProviderUsage)
		return nil
	default:
		fmt.Fprintf(os.Stderr, "unknown AI Provider command %q\n\n%s", cmd, aiProviderUsage)
		return errUsage
	}
}

// cmdAIProviderList lists the installed ACP AI Providers. Orchestrating a workflow needs
// these AI Provider types (node executors) and their model/mode catalogs.
func cmdAIProviderList(args []string) error {
	fs := flag.NewFlagSet("list", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print the raw AI Provider list as JSON (includes full model/mode catalogs)")
	fs.Usage = usageFor("ai-provider", fs, "list [--json]", "List installed ACP AI Providers.")
	if err := parseFlagsNoArgs(fs, args); err != nil {
		return err
	}

	resp, err := newClient().listAIProviders(context.Background())
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(resp.AIProviderList)
	}
	if len(resp.AIProviderList) == 0 {
		fmt.Fprintln(os.Stderr, "no AI Providers installed")
		return nil
	}
	for _, a := range resp.AIProviderList {
		models := 0
		current := "-"
		if a.Models != nil {
			models = len(a.Models.AvailableModels)
			if a.Models.CurrentModelId != "" {
				current = a.Models.CurrentModelId
			}
		}
		fmt.Printf("%s\t%s\tmodels=%d\tcurrent=%s\n", a.Type, a.DisplayName, models, current)
	}
	return nil
}
