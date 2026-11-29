package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"unicode/utf8"

	"github.com/fanlv/quartet/backend/types/model"
)

const apnsUsage = `Usage: quartet-cli apns send [--title <title>] [--content <text> | --file <path>]

Send to the signed-in account's registered iOS devices and archive the full
message. Read UTF-8 from stdin when no content or file is provided.
`

func runAPNSGroup(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Print(apnsUsage)
		return nil
	}
	if args[0] != "send" {
		fmt.Fprintf(os.Stderr, "unknown apns command %q\n\n%s", args[0], apnsUsage)
		return errUsage
	}
	fs := flag.NewFlagSet("send", flag.ContinueOnError)
	title := fs.String("title", "", "notification title, defaults to the start of the content")
	content := fs.String("content", "", "inline UTF-8 text or Markdown")
	file := fs.String("file", "", "read full content from a file or use '-' for stdin")
	key := fs.String("idempotency-key", "", "reuse the same archived message on retry")
	fs.Usage = usageFor("apns", fs, "send [--title <title>] [--content <text> | --file <path>]", "Send and archive an APNs message.")
	if err := parseFlagsNoArgs(fs, args[1:]); err != nil {
		return err
	}
	hasContent, hasFile := false, false
	fs.Visit(func(option *flag.Flag) {
		hasContent = hasContent || option.Name == "content"
		hasFile = hasFile || option.Name == "file"
	})
	if hasContent && hasFile {
		return fmt.Errorf("--content and --file are mutually exclusive")
	}
	if !hasContent {
		var raw []byte
		var err error
		if *file == "" || *file == "-" {
			raw, err = io.ReadAll(os.Stdin)
		} else {
			raw, err = os.ReadFile(*file)
		}
		if err != nil {
			return fmt.Errorf("read APNs message content: %w", err)
		}
		*content = string(raw)
	}
	if !utf8.ValidString(*content) || !utf8.ValidString(*title) {
		return fmt.Errorf("APNs title and content must be valid UTF-8")
	}
	raw, err := newClient().do(context.Background(), http.MethodPost, "/api/v1/push/messages", model.PushMessageSendRequest{
		Title: *title, Content: *content, IdempotencyKey: *key,
	})
	if err != nil {
		return err
	}
	result, err := decode[model.PushMessageSendResponse](raw)
	if err != nil {
		return err
	}
	if result.ID == "" {
		return fmt.Errorf("backend did not return a push message ID: %s", raw)
	}
	if result.QueuedDevices == 0 {
		fmt.Fprintln(os.Stderr, "Message saved. No iOS device was queued for APNs delivery.")
	}
	fmt.Println(string(raw))
	return nil
}
