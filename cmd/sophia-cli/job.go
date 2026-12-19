package main

import (
	"context"
	"flag"
	"fmt"
	"os"
)

const jobUsage = `sophia-cli job — run and manage Sophia conversations

Usage:
  sophia-cli job <command> [flags]

Commands:
  list       List Job summaries, optionally scoped to an Agent
  get        Print one job's full snapshot as JSON
  start      Create a Job and send its first message
  send       Send a message to an existing Job
  wait       Wait for one submitted message to finish
  history    Read a page of Session history
  stop       Stop the current reply and pause the message queue
  queue      Inspect the message queue or continue it
  delete     Delete one Job and its Sessions

Run "sophia-cli job <command> -h" for command-specific flags.
`

// runJobGroup dispatches the `job` group's subcommands.
func runJobGroup(args []string) error {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, jobUsage)
		return errUsage
	}
	cmd := args[0]
	rest := args[1:]
	switch cmd {
	case "list", "ls":
		return cmdJobList(rest)
	case "get":
		return cmdJobGet(rest)
	case "start":
		return cmdJobStart(rest)
	case "send":
		return cmdJobSend(rest)
	case "wait":
		return cmdJobWait(rest)
	case "history":
		return cmdJobHistory(rest)
	case "stop":
		return cmdJobStop(rest)
	case "queue":
		return cmdJobQueue(rest)
	case "delete":
		return cmdJobDelete(rest)
	case "-h", "--help", "help":
		fmt.Print(jobUsage)
		return nil
	default:
		fmt.Fprintf(os.Stderr, "unknown job command %q\n\n%s", cmd, jobUsage)
		return errUsage
	}
}

// cmdJobList lists job summaries. Jobs created by workflow runs and scheduled
// tasks show up here, so this is how a script finds a run it started earlier.
func cmdJobList(args []string) error {
	fs := flag.NewFlagSet("list", flag.ContinueOnError)
	agent := fs.String("agent", "", "only list jobs of this agent ID")
	limit := fs.Int("limit", 0, "max jobs to return (backend default 50, max 200)")
	cursor := fs.String("cursor", "", "continue after the previous page's cursor")
	asJSON := fs.Bool("json", false, "print the raw summary list as JSON")
	fs.Usage = usageFor("job", fs, "list [--agent <id>] [--limit N] [--cursor <cursor>] [--json]",
		"List Job summaries, with pinned Jobs first.")
	if err := parseFlagsNoArgs(fs, args); err != nil {
		return err
	}

	resp, err := newClient().listJobs(context.Background(), *agent, *limit, *cursor)
	if err != nil {
		return err
	}
	if resp.HasMore {
		fmt.Fprintf(os.Stderr, "more Jobs available, use --cursor %q\n", resp.NextCursor)
	}
	if *asJSON {
		return printJSON(resp.Jobs)
	}
	if len(resp.Jobs) == 0 {
		fmt.Fprintln(os.Stderr, "no jobs")
		return nil
	}
	for _, j := range resp.Jobs {
		fmt.Printf("%s\t%s\t%s\t%s\t%s\n", j.ID, j.Status, j.Mode, formatMillis(&j.CreatedAt), j.Title)
	}
	return nil
}

// cmdJobGet prints one job's full snapshot (including lastEventSeq, the SSE
// resume cursor) as indented JSON.
func cmdJobGet(args []string) error {
	fs := flag.NewFlagSet("get", flag.ContinueOnError)
	fs.Usage = usageFor("job", fs, "get <jobId>", "Print a job's full snapshot as JSON.")
	id, err := parseIDAndFlags(fs, args, "jobId")
	if err != nil {
		return err
	}

	raw, err := newClient().getJob(context.Background(), id)
	if err != nil {
		return err
	}
	return printRawJSON(raw)
}

// cmdJobStop stops a running job (a no-op success when it is not running).
func cmdJobStop(args []string) error {
	fs := flag.NewFlagSet("stop", flag.ContinueOnError)
	fs.Usage = usageFor("job", fs, "stop <jobId>", "Stop the current reply and pause pending messages.")
	id, err := parseIDAndFlags(fs, args, "jobId")
	if err != nil {
		return err
	}

	if err := newClient().stopJob(context.Background(), id); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "stopped job %s\n", id)
	return nil
}

func cmdJobQueue(args []string) error {
	resume := len(args) > 0 && args[0] == "continue"
	if resume {
		args = args[1:]
	}
	fs := flag.NewFlagSet("queue", flag.ContinueOnError)
	fs.Usage = usageFor("job", fs, "queue <jobId> | queue continue <jobId>",
		"Print the queue snapshot, optionally after resuming pending messages.")
	id, err := parseIDAndFlags(fs, args, "jobId")
	if err != nil {
		return err
	}
	raw, err := newClient().jobQueue(context.Background(), id, resume)
	if err != nil {
		return err
	}
	return printRawJSON(raw)
}

func cmdJobDelete(args []string) error {
	fs := flag.NewFlagSet("delete", flag.ContinueOnError)
	fs.Usage = usageFor("job", fs, "delete <jobId>", "Delete the specified Job and its Sessions.")
	id, err := parseIDAndFlags(fs, args, "jobId")
	if err != nil {
		return err
	}
	if err := newClient().deleteJob(context.Background(), id); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "deleted job %s\n", id)
	return nil
}
