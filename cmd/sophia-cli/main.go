// Command sophia-cli is the umbrella CLI for driving a Sophia backend from a
// model or a shell. It is organized into command groups:
//
//		sophia-cli workflow <create|list|get|update|delete|validate|run> [flags]
//		sophia-cli schedule <create|list|get|update|delete|toggle|run> [flags]
//		sophia-cli agent <list> [flags]
//		sophia-cli job <list|get|start|send|wait|history|stop|queue|delete> [flags]
//		sophia-cli ai-provider <list> [flags]
//		sophia-cli wechat <send|accounts> [flags]
//		sophia-cli apns send [flags]
//
//	  - workflow manages the CLI workflow library.
//	  - schedule manages cron-scheduled graph-workflow runs.
//	  - agent lists Agents for jobs, schedules, and workflow runs.
//	  - job starts, continues, and manages conversations and their Sessions.
//	  - ai-provider lists the installed ACP AI providers (read-only).
//	  - wechat send pushes a proactive WeChat message through the backend
//	    (POST /api/v1/wechat/send), used by scheduled-job prompts and scripts;
//	    wechat accounts lists the logged-in iLink accounts.
//
// Library boundary for the workflow group (enforced client-side, see
// workflow.go):
//   - create always tags the workflow as type=cli.
//   - update / delete first GET the target and require the CLI library tag,
//     so a model can never modify or remove a user-authored ("user") workflow.
//   - get / list / run work across both libraries (run does not modify the
//     workflow; it creates a job).
//
// Connection:
//   - Base URL: $SOPHIA_BASE_URL, or automatic loopback discovery (HTTPS 443, then HTTP 8090).
//   - Auth: use `sophia-cli auth login`; the session is stored per base URL.
//
// Per the repo convention, every error is printed in full — nothing is hidden.
package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
)

// errUsage marks a command-line usage problem (unknown/missing command). The
// dispatcher prints the usage text itself; main only maps the error to the
// conventional exit code 2, so os.Exit never appears below the dispatch layer.
var errUsage = errors.New("usage error")

const usage = `sophia-cli — command-line tools for a Sophia backend

Usage:
  sophia-cli <group> <command> [flags]

Groups:
  workflow   Manage graph workflows in the CLI-managed library
  schedule   Manage cron-scheduled graph-workflow runs
  agent      List Agents and the main Agent
  job        Run and manage Job conversations
  ai-provider  List installed ACP AI providers (read-only)
  wechat     WeChat helpers (send proactive messages via the backend)
  apns       Send a message to your registered iOS devices
  auth       Login, inspect, or clear the current user session

Run "sophia-cli <group> -h" for a group's commands, or
"sophia-cli workflow <command> -h" for command-specific flags.

Environment:
  SOPHIA_BASE_URL   Backend base URL (default: probe loopback HTTPS 443, then HTTP 8090)
`

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}

	group := os.Args[1]
	args := os.Args[2:]

	var err error
	switch group {
	case "workflow", "wf":
		err = runWorkflowGroup(args)
	case "schedule", "sched":
		err = runScheduleGroup(args)
	case "agent":
		err = runAgentGroup(args)
	case "job":
		err = runJobGroup(args)
	case "ai-provider":
		err = runAIProviderGroup(args)
	case "wechat", "wx":
		err = runWeChatGroup(args)
	case "apns":
		err = runAPNSGroup(args)
	case "auth":
		err = runAuthGroup(args)
	case "-h", "--help", "help":
		fmt.Print(usage)
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown group %q\n\n%s", group, usage)
		os.Exit(2)
	}

	if err != nil {
		// A subcommand's -h/--help prints its usage and returns flag.ErrHelp;
		// that is not a failure, so exit cleanly without an error line.
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		// A usage problem (unknown/missing command) was already reported with
		// its usage text; exit with the conventional usage-error code 2.
		if errors.Is(err, errUsage) {
			os.Exit(2)
		}
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

const workflowUsage = `sophia-cli workflow — manage Sophia graph workflows (CLI-managed library)

Usage:
  sophia-cli workflow <command> [flags]

Commands:
  create     Create a new workflow (always tagged type=cli)
  list       List workflows (default: CLI-managed library only)
  get        Print one workflow as full JSON
  update     Update a CLI-managed workflow
  delete     Delete a CLI-managed workflow
  validate   Statically validate a workflow config (no persistence)
  run        Start a graph run of a saved workflow

Run "sophia-cli workflow <command> -h" for command-specific flags.
`

// runWorkflowGroup dispatches the `workflow` group's subcommands.
func runWorkflowGroup(args []string) error {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, workflowUsage)
		return errUsage
	}
	cmd := args[0]
	rest := args[1:]
	switch cmd {
	case "create":
		return cmdCreate(rest)
	case "list", "ls":
		return cmdList(rest)
	case "get":
		return cmdGet(rest)
	case "update":
		return cmdUpdate(rest)
	case "delete", "rm":
		return cmdDelete(rest)
	case "validate":
		return cmdValidate(rest)
	case "run":
		return cmdRun(rest)
	case "-h", "--help", "help":
		fmt.Print(workflowUsage)
		return nil
	default:
		fmt.Fprintf(os.Stderr, "unknown workflow command %q\n\n%s", cmd, workflowUsage)
		return errUsage
	}
}
