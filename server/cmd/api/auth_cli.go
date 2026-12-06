package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/IvanLi-CN/token-ne/server/internal/authsettings"
	"github.com/IvanLi-CN/token-ne/server/internal/config"
	"github.com/IvanLi-CN/token-ne/server/internal/store"
	"github.com/google/uuid"
)

const authUsage = "usage: api auth local-login enable | api auth admin archive|restore|purge <username> --confirm <username> [--reason TEXT]"

// authCommand keeps the existing break-glass local-login entry point and adds
// the administrator lifecycle commands. It is dispatched before full
// configuration loading so a broken auth environment cannot block recovery.
func authCommand(args []string) error {
	if len(args) == 0 {
		return errors.New(authUsage)
	}
	switch args[0] {
	case "local-login":
		return authLocalLogin(args)
	case "admin":
		return authAdmin(args[1:])
	default:
		return errors.New(authUsage)
	}
}

type adminAction struct {
	action   string
	username string
	reason   *string
}

// parseAdminActionArgs validates the whole command before the database is
// opened. The confirmation must equal the username exactly; anything else
// fails without a mutation.
func parseAdminActionArgs(action string, args []string) (adminAction, error) {
	switch action {
	case "archive", "restore", "purge":
	default:
		return adminAction{}, fmt.Errorf("unknown admin action %q; %s", action, authUsage)
	}
	out := adminAction{action: action}
	var confirm, reason string
	haveConfirm := false
	for i := 0; i < len(args); i++ {
		switch arg := args[i]; {
		case arg == "--confirm":
			if i+1 >= len(args) {
				return adminAction{}, errors.New("--confirm requires a value")
			}
			confirm, haveConfirm = args[i+1], true
			i++
		case strings.HasPrefix(arg, "--confirm="):
			confirm, haveConfirm = strings.TrimPrefix(arg, "--confirm="), true
		case arg == "--reason":
			if i+1 >= len(args) {
				return adminAction{}, errors.New("--reason requires a value")
			}
			reason = args[i+1]
			i++
		case strings.HasPrefix(arg, "--reason="):
			reason = strings.TrimPrefix(arg, "--reason=")
		case strings.HasPrefix(arg, "-"):
			return adminAction{}, fmt.Errorf("unknown option %q", arg)
		default:
			if out.username != "" {
				return adminAction{}, errors.New("exactly one username is required")
			}
			out.username = arg
		}
	}
	if out.username == "" {
		return adminAction{}, errors.New("username is required")
	}
	if !haveConfirm {
		return adminAction{}, errors.New("--confirm is required")
	}
	if confirm != out.username {
		return adminAction{}, fmt.Errorf("--confirm must exactly match username %q", out.username)
	}
	if reason != "" {
		out.reason = &reason
	}
	return out, nil
}

func authAdmin(args []string) error {
	if len(args) == 0 {
		return errors.New(authUsage)
	}
	in, e := parseAdminActionArgs(args[0], args[1:])
	if e != nil {
		return e
	}
	cfg, e := config.LoadForAdminCLI()
	if e != nil {
		return e
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, e := store.Open(ctx, cfg.DatabaseURL)
	if e != nil {
		return e
	}
	defer repo.Close()
	admin, e := repo.AdminByUsernameIncludingArchived(ctx, in.username)
	if e != nil {
		return fmt.Errorf("administrator %q: %w", in.username, e)
	}
	audit := store.Audit{
		ID:         uuid.NewString(),
		Actor:      "cli",
		Action:     "admin." + in.action,
		TargetType: "admin",
		TargetID:   &admin.ID,
		Payload:    json.RawMessage(`{}`),
	}
	switch in.action {
	case "archive":
		out, err := repo.ArchiveAdmin(ctx, admin.ID, in.reason, audit)
		if err != nil {
			return fmt.Errorf("archive administrator %q: %w", in.username, err)
		}
		fmt.Printf("administrator %q archived\n", out.Username)
	case "restore":
		out, err := repo.RestoreAdmin(ctx, admin.ID, in.reason, audit)
		if err != nil {
			return fmt.Errorf("restore administrator %q: %w", in.username, err)
		}
		fmt.Printf("administrator %q restored\n", out.Username)
	case "purge":
		if err := repo.PurgeAdmin(ctx, admin.ID, in.reason, audit); err != nil {
			return fmt.Errorf("purge administrator %q: %w", in.username, err)
		}
		fmt.Printf("administrator %q purged\n", in.username)
	}
	return nil
}

func authLocalLogin(args []string) error {
	if len(args) != 2 || args[0] != "local-login" || args[1] != "enable" {
		return errors.New("usage: api auth local-login enable")
	}
	cfg, e := config.LoadForAuthCLI()
	if e != nil {
		return e
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	repo, e := store.Open(ctx, cfg.DatabaseURL)
	if e != nil {
		return e
	}
	defer repo.Close()
	if e = repo.Bootstrap(ctx, cfg.AdminUsername, cfg.AdminPassword); e != nil {
		return e
	}
	admin, e := repo.AdminByUsername(ctx, cfg.AdminUsername)
	if e != nil {
		return fmt.Errorf("administrator %q: %w", cfg.AdminUsername, e)
	}
	payload, _ := json.Marshal(map[string]string{"source": "cli"})
	audit := store.Audit{
		ID:         uuid.NewString(),
		Actor:      "cli",
		Action:     "auth.local_login.enable",
		TargetType: "admin",
		TargetID:   &admin.ID,
		Payload:    payload,
	}
	if e = authsettings.EnableLocalLogin(ctx, repo, cfg, admin.ID, audit); e != nil {
		return e
	}
	fmt.Println("local login enabled")
	return nil
}
