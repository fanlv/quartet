package main

import (
	"context"
	"flag"
	"fmt"
	"os"
)

const agentUsage = "Usage: quartet-cli agent list [--json]\n"

func runAgentGroup(args []string) error {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, agentUsage)
		return errUsage
	}
	switch args[0] {
	case "list", "ls":
		return cmdAgentList(args[1:])
	case "-h", "--help", "help":
		fmt.Print(agentUsage)
		return nil
	default:
		fmt.Fprintf(os.Stderr, "unknown agent command %q\n\n%s", args[0], agentUsage)
		return errUsage
	}
}

func cmdAgentList(args []string) error {
	fs := flag.NewFlagSet("list", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "print the Agent list as JSON")
	fs.Usage = usageFor("agent", fs, "list [--json]", "List Agents and their local working directories.")
	if err := parseFlagsNoArgs(fs, args); err != nil {
		return err
	}
	response, err := newClient().listAgents(context.Background())
	if err != nil {
		return err
	}
	for _, warning := range response.Warnings {
		fmt.Fprintln(os.Stderr, warning)
	}
	if *asJSON {
		return printJSON(response.Agents)
	}
	for _, agent := range response.Agents {
		role := ""
		if agent.IsMain {
			role = "\tmain"
		}
		fmt.Printf("%s\t%s\t%s%s\n", agent.ID, agent.Title, agent.Workdir, role)
	}
	return nil
}
