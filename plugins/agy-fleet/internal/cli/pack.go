package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"agy-fleet/internal/client"
	"agy-fleet/internal/config"
	"agy-fleet/internal/gitops"
	"agy-fleet/internal/pack"
	"agy-fleet/internal/types"
	"agy-fleet/internal/worker"
)

func runWorkerApplyPack(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("worker apply-pack", flag.ContinueOnError)
	filePath := fs.String("file", "", "Path to pack JSON file (or '-' for stdin)")
	packRef := fs.String("pack", "", "Built-in or saved pack name")
	noRestart := fs.Bool("no-restart", false, "Do not reinstall/restart the worker service after applying pack")
	skipVerify := fs.Bool("skip-verify", false, "Skip post-apply verification commands")
	strict := fs.Bool("strict", false, "Exit non-zero if any post-apply verification check fails")
	asJSON := fs.Bool("json", false, "Output JSON result")
	if helped, err := parseFlags(fs, args); helped || err != nil {
		return err
	}

	var spec *pack.PackSpec
	var err error
	switch {
	case *filePath == "-":
		raw, rerr := io.ReadAll(os.Stdin)
		if rerr != nil {
			return rerr
		}
		var parsed pack.PackSpec
		if jerr := json.Unmarshal(raw, &parsed); jerr != nil {
			return fmt.Errorf("parse pack json from stdin: %w", jerr)
		}
		if verr := parsed.Validate(); verr != nil {
			return verr
		}
		spec = &parsed
	case *filePath != "":
		spec, err = pack.LoadFile(*filePath)
		if err != nil {
			return err
		}
	case *packRef != "":
		spec, _, err = pack.Resolve(*packRef)
		if err != nil {
			return err
		}
	default:
		return errors.New("usage: agy-fleet worker apply-pack --file <path|-> | --pack <name> [--no-restart] [--skip-verify] [--json]")
	}

	logW := io.Writer(os.Stderr)
	if *asJSON {
		logW = io.Discard
	}
	res, err := pack.ApplyLocal(ctx, spec, pack.ApplyOptions{
		SkipVerify: *skipVerify,
		LogWriter:  logW,
	})
	if err != nil {
		return err
	}

	if !*noRestart {
		if exe, eerr := os.Executable(); eerr == nil {
			if _, serr := worker.InstallService(exe); serr != nil {
				res.Warnings = append(res.Warnings, "service restart warning: "+serr.Error())
			}
		}
	}

	if *asJSON {
		if jerr := printJSON(res); jerr != nil {
			return jerr
		}
		if *strict && res.Pack.Verified != nil && !*res.Pack.Verified {
			return errors.New("one or more pack verification checks failed (--strict)")
		}
		return nil
	}
	fmt.Printf("Applied pack %s (%s) -> %s\n", res.Pack.Name, res.Pack.Digest, res.PackBinDir)
	for k, v := range res.Pack.Tools {
		fmt.Printf("  tool %-8s %s\n", k, v)
	}
	for cmd, out := range res.Verified {
		fmt.Printf("  ok   %-18s -> %s\n", cmd, out)
	}
	for _, w := range res.Warnings {
		fmt.Fprintf(os.Stderr, "warning: %s\n", w)
	}
	if *strict && res.Pack.Verified != nil && !*res.Pack.Verified {
		return errors.New("one or more pack verification checks failed (--strict)")
	}
	return nil
}

func runPack(ctx context.Context, args []string) error {
	const usage = `usage: agy-fleet pack <list|show|init|status|apply> [args...]

Subcommands:
  list                                         List built-in and saved packs (~/.agy-fleet/packs/)
  show <pack-or-file>                          Inspect pack manifest and image-style sha256 digest
  init <name> [--from dev-standard]            Create an editable pack JSON in ~/.agy-fleet/packs/<name>.json
  status [pack-or-file]                        Check pack digest drift across all reachable workers
  apply <pack-or-file> <worker|--all> [flags]  Provision pack tools, config, and optional repo mirrors on workers`

	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	switch args[0] {
	case "list":
		return runPackList(args[1:])
	case "show":
		return runPackShow(args[1:])
	case "init":
		return runPackInit(args[1:])
	case "status":
		return runPackStatus(ctx, args[1:])
	case "apply":
		return runPackApply(ctx, args[1:])
	default:
		return fmt.Errorf("unknown pack subcommand %q\n%s", args[0], usage)
	}
}

func runPackList(args []string) error {
	fs := flag.NewFlagSet("pack list", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args); helped || err != nil {
		return err
	}
	entries := pack.ListAll()
	if *asJSON {
		return printJSON(entries)
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "PACK\tDIGEST\tSOURCE\tMAX_BUNDLE\tTOOLS\tDESCRIPTION")
	for _, e := range entries {
		var tools []string
		for _, t := range e.Spec.Tools {
			tools = append(tools, t.Name+"@"+t.Version)
		}
		mb := "-"
		if e.Spec.MaxBundleMB > 0 {
			mb = fmt.Sprintf("%dMB", e.Spec.MaxBundleMB)
		}
		src := e.Source
		if strings.HasPrefix(src, "saved:") {
			src = "saved"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n",
			e.Spec.Name, e.Digest, src, mb, strings.Join(tools, ","), e.Spec.Description)
	}
	return tw.Flush()
}

func runPackShow(args []string) error {
	const usage = "usage: agy-fleet pack show <pack-or-file> [--json]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	ref := args[0]
	fs := flag.NewFlagSet("pack show", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	spec, src, err := pack.Resolve(ref)
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(map[string]any{"source": src, "digest": spec.Digest(), "spec": spec})
	}
	fmt.Printf("Pack:        %s (%s)\n", spec.Name, spec.Digest())
	fmt.Printf("Source:      %s\n", src)
	if spec.Description != "" {
		fmt.Printf("Description: %s\n", spec.Description)
	}
	if spec.MaxJobs > 0 || spec.MaxBundleMB > 0 {
		fmt.Printf("Limits:      max_jobs=%d max_bundle_mb=%d\n", spec.MaxJobs, spec.MaxBundleMB)
	}
	if len(spec.Tags) > 0 {
		fmt.Printf("Tags:        %s\n", strings.Join(spec.Tags, ", "))
	}
	if len(spec.Tools) > 0 {
		fmt.Println("Tools:")
		for _, t := range spec.Tools {
			fmt.Printf("  - %s@%s\n", t.Name, t.Version)
		}
	}
	if len(spec.Repos) > 0 {
		fmt.Printf("Pre-seed:    %s\n", strings.Join(spec.Repos, ", "))
	}
	return nil
}

func runPackInit(args []string) error {
	const usage = "usage: agy-fleet pack init <name> [--from dev-standard] [--max-bundle-mb 4096] [--max-jobs 2] [--repos /path/a,/path/b]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	name := args[0]
	fs := flag.NewFlagSet("pack init", flag.ContinueOnError)
	from := fs.String("from", "dev-standard", "Base built-in or saved pack to copy")
	maxBundleMB := fs.Int64("max-bundle-mb", 0, "Override max_bundle_mb")
	maxJobs := fs.Int("max-jobs", 0, "Override max_jobs")
	reposCSV := fs.String("repos", "", "Comma-separated local repo paths to pre-seed when applying this pack")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	base, _, err := pack.Resolve(*from)
	if err != nil {
		return err
	}
	cp := *base
	cp.Name = name
	if *maxBundleMB > 0 {
		cp.MaxBundleMB = *maxBundleMB
	}
	if *maxJobs > 0 {
		cp.MaxJobs = *maxJobs
	}
	if *reposCSV != "" {
		cp.Repos = splitCSV(*reposCSV)
	}
	savedPath, err := pack.Save(&cp)
	if err != nil {
		return err
	}
	fmt.Printf("Saved pack %q (%s) to %s\n", cp.Name, cp.Digest(), savedPath)
	return nil
}

func runPackStatus(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("pack status", flag.ContinueOnError)
	failOnDrift := fs.Bool("fail-on-drift", false, "Exit non-zero if any trusted worker is not IN_SYNC")
	asJSON := fs.Bool("json", false, "Output JSON")
	var targetRef string
	var flagArgs []string
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		targetRef = args[0]
		flagArgs = args[1:]
	} else {
		flagArgs = args
	}
	if helped, err := parseFlags(fs, flagArgs); helped || err != nil {
		return err
	}

	var expected *pack.PackSpec
	if targetRef != "" {
		var err error
		expected, _, err = pack.Resolve(targetRef)
		if err != nil {
			return err
		}
	}

	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	workers := client.New(cfg).DiscoverWorkers(ctx)

	type row struct {
		Worker      string   `json:"worker"`
		Pack        string   `json:"pack,omitempty"`
		Digest      string   `json:"digest,omitempty"`
		Expected    string   `json:"expected_digest,omitempty"`
		SyncState   string   `json:"sync_state"`
		MaxBundleMB int64    `json:"max_bundle_mb,omitempty"`
		Toolchains  []string `json:"toolchains,omitempty"`
	}
	var rows []row
	for _, w := range workers {
		if !w.Trusted {
			continue
		}
		r := row{Worker: w.Name, SyncState: "UNREACHABLE"}
		if !w.Reachable || w.Health == nil {
			rows = append(rows, r)
			continue
		}
		h := w.Health
		r.MaxBundleMB = h.MaxBundleMB
		r.Toolchains = h.Toolchains
		if h.Pack != nil {
			r.Pack = h.Pack.Name
			r.Digest = h.Pack.Digest
		}

		refSpec := expected
		if refSpec == nil && h.Pack != nil {
			if resolved, _, rerr := pack.Resolve(h.Pack.Name); rerr == nil {
				refSpec = resolved
			}
		}
		switch {
		case h.Pack == nil:
			r.SyncState = "NONE"
			if expected != nil {
				r.Expected = expected.Digest()
			}
		case refSpec == nil:
			r.SyncState = "CUSTOM"
		case expected != nil && !strings.EqualFold(h.Pack.Name, expected.Name):
			r.Expected = expected.Digest()
			r.SyncState = "DIFFERENT(" + h.Pack.Name + ")"
		case h.Pack.Digest == refSpec.Digest():
			r.Expected = refSpec.Digest()
			if h.Pack.Verified != nil && !*h.Pack.Verified {
				r.SyncState = "UNVERIFIED"
			} else {
				r.SyncState = "IN_SYNC"
			}
		default:
			r.Expected = refSpec.Digest()
			r.SyncState = "DRIFTED"
		}
		rows = append(rows, r)
	}

	driftedCount := 0
	for _, r := range rows {
		if r.SyncState != "IN_SYNC" {
			driftedCount++
		}
	}

	if *asJSON {
		if jerr := printJSON(rows); jerr != nil {
			return jerr
		}
		if *failOnDrift {
			if len(rows) == 0 {
				return errors.New("pack drift check failed: no trusted workers discovered")
			}
			if driftedCount > 0 {
				return fmt.Errorf("pack drift detected (%d/%d workers not IN_SYNC)", driftedCount, len(rows))
			}
		}
		return nil
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "WORKER\tPACK\tDIGEST\tSTATE\tMAX_BUNDLE\tTOOLCHAINS")
	for _, r := range rows {
		p := r.Pack
		if p == "" {
			p = "-"
		}
		d := r.Digest
		if d == "" {
			d = "-"
		}
		mb := "-"
		if r.MaxBundleMB > 0 {
			mb = fmt.Sprintf("%dMB", r.MaxBundleMB)
		}
		tc := strings.Join(r.Toolchains, ",")
		if tc == "" {
			tc = "-"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", r.Worker, p, d, r.SyncState, mb, tc)
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	if *failOnDrift {
		if len(rows) == 0 {
			return errors.New("pack drift check failed: no trusted workers discovered")
		}
		if driftedCount > 0 {
			return fmt.Errorf("pack drift detected (%d/%d workers not IN_SYNC)", driftedCount, len(rows))
		}
	}
	return nil
}

func runPackApply(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet pack apply <pack-or-file> <worker|--all> [--sync-binary=true] [--seed-repos=true] [--seed-repo /path] [--src dir] [--no-restart] [--strict] [--force] [--dry-run] [--json]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	packRef := args[0]
	rest := args[1:]

	var targetWorkers []string
	var flagArgs []string
	for i := 0; i < len(rest); i++ {
		if strings.HasPrefix(rest[i], "-") {
			flagArgs = append(flagArgs, rest[i:]...)
			break
		}
		targetWorkers = append(targetWorkers, rest[i])
	}

	fs := flag.NewFlagSet("pack apply", flag.ContinueOnError)
	applyAll := fs.Bool("all", false, "Apply pack to all reachable trusted workers")
	syncBinary := fs.Bool("sync-binary", true, "Cross-compile and update remote agy-fleet binary before applying pack")
	seedRepos := fs.Bool("seed-repos", true, "Pre-seed repos listed in pack.repos or --seed-repo over SSH")
	var extraRepos stringSliceFlag
	fs.Var(&extraRepos, "seed-repo", "Local git repo path to pre-seed onto target worker(s) (repeatable)")
	srcDir := fs.String("src", "", "Path to agy-fleet Go source directory (auto-detected if omitted)")
	noRestart := fs.Bool("no-restart", false, "Do not restart remote worker service after applying pack")
	strict := fs.Bool("strict", false, "Fail apply if any remote verification check fails")
	force := fs.Bool("force", false, "Restart and apply even if a target worker has active jobs")
	dryRun := fs.Bool("dry-run", false, "Show planned changes without modifying remote workers")
	asJSON := fs.Bool("json", false, "Output JSON summary")
	if helped, err := parseFlags(fs, flagArgs); helped || err != nil {
		return err
	}
	// Accept positional worker targets after flags too (e.g. `pack apply dev-standard --seed-repo ... nuc-gm1-debian`).
	targetWorkers = append(targetWorkers, fs.Args()...)

	if !*applyAll && len(targetWorkers) == 0 {
		return errors.New("specify one or more worker names/SSH hosts or pass --all")
	}

	spec, srcLabel, err := pack.Resolve(packRef)
	if err != nil {
		return err
	}
	specBytes, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return err
	}
	specBytes = append(specBytes, '\n')

	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	discovered := cl.DiscoverWorkers(ctx)

	type applyTarget struct {
		name    string
		sshHost string
		info    *types.WorkerInfo
	}
	var targets []applyTarget
	seenSSH := make(map[string]bool)

	addTarget := func(name, sshHost string, info *types.WorkerInfo) error {
		if strings.HasPrefix(sshHost, "-") || strings.TrimSpace(sshHost) == "" {
			return fmt.Errorf("invalid ssh host %q for worker %q", sshHost, name)
		}
		key := strings.ToLower(sshHost)
		if seenSSH[key] {
			return nil
		}
		seenSSH[key] = true
		targets = append(targets, applyTarget{name: name, sshHost: sshHost, info: info})
		return nil
	}

	if *applyAll {
		for i := range discovered {
			w := discovered[i]
			if !w.Trusted || !w.Reachable {
				continue
			}
			sshHost := resolveSSHHost(&w)
			if err := addTarget(w.Name, sshHost, &w); err != nil {
				return err
			}
		}
		if len(targets) == 0 {
			return errors.New("no reachable trusted workers found for --all")
		}
	} else {
		for _, want := range targetWorkers {
			var matched *types.WorkerInfo
			for i := range discovered {
				w := &discovered[i]
				if strings.EqualFold(w.Name, want) || strings.EqualFold(w.Alias, want) || w.TailscaleIP == want || strings.EqualFold(w.DNSName, want) {
					matched = w
					break
				}
			}
			if matched != nil {
				if err := addTarget(matched.Name, resolveSSHHost(matched), matched); err != nil {
					return err
				}
			} else {
				// Allow raw SSH host (e.g. user@host or hostname).
				if err := addTarget(want, want, nil); err != nil {
					return err
				}
			}
		}
	}

	reposToSeed := make([]string, 0, len(spec.Repos)+len(extraRepos))
	if *seedRepos {
		seenRepo := make(map[string]bool)
		for _, raw := range append(append([]string(nil), spec.Repos...), extraRepos...) {
			exp := expandHomeLocal(raw)
			if exp == "" || seenRepo[exp] {
				continue
			}
			seenRepo[exp] = true
			reposToSeed = append(reposToSeed, exp)
		}
	}

	type targetReport struct {
		Worker      string            `json:"worker"`
		SSHHost     string            `json:"ssh_host"`
		Platform    string            `json:"platform,omitempty"`
		Pack        string            `json:"pack"`
		Digest      string            `json:"digest"`
		Status      string            `json:"status"`
		Tools       map[string]string `json:"tools,omitempty"`
		Verified    map[string]string `json:"verified,omitempty"`
		SeededRepos []string          `json:"seeded_repos,omitempty"`
		Warnings    []string          `json:"warnings,omitempty"`
		Error       string            `json:"error,omitempty"`
	}

	if *dryRun {
		var reports []targetReport
		for _, t := range targets {
			dr := targetReport{
				Worker:      t.name,
				SSHHost:     t.sshHost,
				Pack:        spec.Name,
				Digest:      spec.Digest(),
				Status:      "dry_run",
				SeededRepos: reposToSeed,
			}
			if t.info != nil && t.info.Health != nil && t.info.Health.ActiveJobs > 0 && !*force && !*noRestart {
				dr.Warnings = append(dr.Warnings, fmt.Sprintf("worker has %d active job(s); apply will refuse restart without --force or --no-restart", t.info.Health.ActiveJobs))
			}
			reports = append(reports, dr)
		}
		if *asJSON {
			return printJSON(map[string]any{"pack": spec.Name, "digest": spec.Digest(), "source": srcLabel, "targets": reports})
		}
		fmt.Printf("Dry run: pack %s (%s, %s) would apply to %d worker(s):\n", spec.Name, spec.Digest(), srcLabel, len(reports))
		for _, r := range reports {
			fmt.Printf("  - %s (%s)\n", r.Worker, r.SSHHost)
			for _, w := range r.Warnings {
				fmt.Printf("    warning: %s\n", w)
			}
		}
		return nil
	}

	// Cache cross-compiled binaries by goos/goarch across targets.
	builtBins := make(map[string]string)
	defer func() {
		for _, p := range builtBins {
			_ = os.Remove(p)
		}
	}()

	modDir := ""
	syncBinaryWarn := ""
	if *syncBinary {
		modDir = locateFleetSourceDir(*srcDir)
		if modDir == "" {
			syncBinaryWarn = "skipped --sync-binary because agy-fleet Go source directory (go.mod) was not found; pass --src <dir> or --sync-binary=false"
			if !*asJSON {
				fmt.Fprintf(os.Stderr, "[pack:%s] warning: %s\n", spec.Name, syncBinaryWarn)
			}
		}
	}

	var reports []targetReport
	anyFailed := false

	for _, t := range targets {
		rep := targetReport{
			Worker:  t.name,
			SSHHost: t.sshHost,
			Pack:    spec.Name,
			Digest:  spec.Digest(),
		}
		if syncBinaryWarn != "" {
			rep.Warnings = append(rep.Warnings, syncBinaryWarn)
		}
		// Guard against restarting a worker with active in-flight jobs unless --force or --no-restart is passed.
		if t.info != nil && t.info.Health != nil && t.info.Health.ActiveJobs > 0 && !*force && !*noRestart {
			rep.Status = "busy"
			rep.Error = fmt.Sprintf("worker has %d active job(s); wait for completion or pass --force (or --no-restart)", t.info.Health.ActiveJobs)
			reports = append(reports, rep)
			anyFailed = true
			continue
		}
		if !*asJSON {
			fmt.Fprintf(os.Stderr, "[pack:%s] applying to %s (%s)...\n", spec.Name, t.name, t.sshHost)
		}

		// 1. Detect remote OS/arch and $HOME.
		probeOut, err := exec.CommandContext(ctx, "ssh", "--", t.sshHost, `uname -s -m; printf '%s\n' "$HOME"`).CombinedOutput()
		if err != nil {
			rep.Status = "failed"
			rep.Error = fmt.Sprintf("ssh probe failed: %s (%v)", strings.TrimSpace(string(probeOut)), err)
			reports = append(reports, rep)
			anyFailed = true
			continue
		}
		pLines := strings.Split(strings.TrimRight(string(probeOut), "\r\n"), "\n")
		fields := strings.Fields(strings.TrimSpace(pLines[0]))
		if len(fields) < 2 {
			rep.Status = "failed"
			rep.Error = fmt.Sprintf("unexpected uname output: %q", pLines[0])
			reports = append(reports, rep)
			anyFailed = true
			continue
		}
		goos := strings.ToLower(fields[0])
		goarch := mapArch(fields[1])
		rep.Platform = goos + "/" + goarch
		remoteHome := ""
		if len(pLines) >= 2 {
			remoteHome = strings.TrimSpace(pLines[1])
		}

		// 2. Optionally cross-compile and upload latest agy-fleet binary (cached per platform).
		if *syncBinary && modDir != "" {
			binPath, ok := builtBins[rep.Platform]
			if !ok {
				tmpBin, terr := os.CreateTemp("", "agy-fleet-pack-bin-*")
				if terr != nil {
					rep.Status = "failed"
					rep.Error = terr.Error()
					reports = append(reports, rep)
					anyFailed = true
					continue
				}
				binPath = tmpBin.Name()
				_ = tmpBin.Close()
				if !*asJSON {
					fmt.Fprintf(os.Stderr, "[pack:%s] building agy-fleet binary for %s...\n", spec.Name, rep.Platform)
				}
				bCmd := exec.CommandContext(ctx, "go", "build", "-trimpath", "-ldflags=-s -w", "-o", binPath, "./cmd/agy-fleet")
				bCmd.Dir = modDir
				bCmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS="+goos, "GOARCH="+goarch)
				if bOut, bErr := bCmd.CombinedOutput(); bErr != nil {
					_ = os.Remove(binPath)
					rep.Status = "failed"
					rep.Error = fmt.Sprintf("go build %s failed: %s (%v)", rep.Platform, strings.TrimSpace(string(bOut)), bErr)
					reports = append(reports, rep)
					anyFailed = true
					continue
				}
				builtBins[rep.Platform] = binPath
			}
			if out, err := exec.CommandContext(ctx, "ssh", "--", t.sshHost, "mkdir -p ~/.agy-fleet/bin && chmod 700 ~/.agy-fleet").CombinedOutput(); err != nil {
				rep.Status = "failed"
				rep.Error = fmt.Sprintf("remote mkdir failed: %s (%v)", strings.TrimSpace(string(out)), err)
				reports = append(reports, rep)
				anyFailed = true
				continue
			}
			if out, err := exec.CommandContext(ctx, "scp", "--", binPath, t.sshHost+":~/.agy-fleet/bin/agy-fleet.new").CombinedOutput(); err != nil {
				rep.Status = "failed"
				rep.Error = fmt.Sprintf("scp binary failed: %s (%v)", strings.TrimSpace(string(out)), err)
				reports = append(reports, rep)
				anyFailed = true
				continue
			}
			if out, err := exec.CommandContext(ctx, "ssh", "--", t.sshHost, "chmod 755 ~/.agy-fleet/bin/agy-fleet.new && mv ~/.agy-fleet/bin/agy-fleet.new ~/.agy-fleet/bin/agy-fleet").CombinedOutput(); err != nil {
				rep.Status = "failed"
				rep.Error = fmt.Sprintf("install binary failed: %s (%v)", strings.TrimSpace(string(out)), err)
				reports = append(reports, rep)
				anyFailed = true
				continue
			}
		}

		// 3. Apply pack on remote worker via `agy-fleet worker apply-pack --file - --json`.
		remoteCmd := "~/.agy-fleet/bin/agy-fleet worker apply-pack --file - --json"
		if *noRestart {
			remoteCmd += " --no-restart"
		}
		if *strict {
			remoteCmd += " --strict"
		}
		applyCmd := exec.CommandContext(ctx, "ssh", "--", t.sshHost, remoteCmd)
		applyCmd.Stdin = strings.NewReader(string(specBytes))
		var applyStdout, applyStderr bytes.Buffer
		applyCmd.Stdout = &applyStdout
		applyCmd.Stderr = &applyStderr
		applyErr := applyCmd.Run()
		if applyErr != nil {
			combined := strings.TrimSpace(applyStderr.String())
			if outStr := strings.TrimSpace(applyStdout.String()); outStr != "" {
				if combined != "" {
					combined += " | " + outStr
				} else {
					combined = outStr
				}
			}
			rep.Status = "failed"
			rep.Error = fmt.Sprintf("remote apply-pack failed: %s (%v)", combined, applyErr)
			reports = append(reports, rep)
			anyFailed = true
			continue
		}
		var applyRes pack.ApplyResult
		parsedApply := false
		if jerr := json.Unmarshal(applyStdout.Bytes(), &applyRes); jerr != nil {
			rep.Warnings = append(rep.Warnings, fmt.Sprintf("failed to parse remote apply-pack JSON output: %v", jerr))
		} else {
			parsedApply = true
			rep.Tools = applyRes.Pack.Tools
			rep.Verified = applyRes.Verified
			rep.Warnings = append(rep.Warnings, applyRes.Warnings...)
		}
		if errText := strings.TrimSpace(applyStderr.String()); errText != "" {
			rep.Warnings = append(rep.Warnings, "remote stderr: "+errText)
		}

		// 4. Pre-seed any repos configured in the pack or via --seed-repo over SSH.
		remoteDataDir := ""
		if parsedApply && strings.TrimSpace(applyRes.PackBinDir) != "" {
			remoteDataDir = filepath.Dir(applyRes.PackBinDir)
		} else if remoteHome != "" {
			remoteDataDir = remoteHome + "/.agy-fleet"
		}
		if len(reposToSeed) > 0 && remoteDataDir != "" {
			for _, localRepo := range reposToSeed {
				repoInfo, rerr := gitops.InspectLocalRepo(ctx, localRepo)
				if rerr != nil {
					rep.Warnings = append(rep.Warnings, fmt.Sprintf("seed %s skipped: %v", localRepo, rerr))
					continue
				}
				if verr := types.ValidateRepoKey(repoInfo.RepoKey); verr != nil {
					rep.Warnings = append(rep.Warnings, fmt.Sprintf("seed %s skipped: %v", localRepo, verr))
					continue
				}
				if !*asJSON {
					fmt.Fprintf(os.Stderr, "[pack:%s] seeding repo mirror %s -> %s...\n", spec.Name, repoInfo.RepoKey, t.name)
				}
				remoteBare := remoteDataDir + "/repos/" + repoInfo.RepoKey + ".git"
				initScript := fmt.Sprintf("mkdir -p %q && ([ -d %q ] || git init --bare %q)", filepath.Dir(remoteBare), remoteBare, remoteBare)
				if out, ierr := exec.CommandContext(ctx, "ssh", "--", t.sshHost, initScript).CombinedOutput(); ierr != nil {
					rep.Warnings = append(rep.Warnings, fmt.Sprintf("init mirror %s failed: %s", repoInfo.RepoKey, strings.TrimSpace(string(out))))
					continue
				}
				sshURL := "ssh://" + t.sshHost + remoteBare
				pushCmd := exec.CommandContext(ctx, "git", "-C", repoInfo.RootDir, "push", "--force", sshURL, "+refs/heads/*:refs/remotes/origin/*")
				pushCmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
				if out, perr := pushCmd.CombinedOutput(); perr != nil {
					rep.Warnings = append(rep.Warnings, fmt.Sprintf("push mirror %s failed: %s", repoInfo.RepoKey, strings.TrimSpace(string(out))))
					continue
				}
				rep.SeededRepos = append(rep.SeededRepos, repoInfo.RepoKey)
			}
		}

		// 5. Verify worker came back healthy with matching pack digest.
		if t.info != nil && !*noRestart {
			time.Sleep(800 * time.Millisecond)
			tok := t.info.AuthToken
			if tok == "" {
				tok = cfg.Token
			}
			if h, herr := cl.ProbeHealth(ctx, t.info.URL, tok); herr == nil {
				if h.Pack == nil || h.Pack.Digest != spec.Digest() {
					rep.Warnings = append(rep.Warnings, "worker health probe did not yet report matching pack digest")
				}
			} else {
				rep.Warnings = append(rep.Warnings, fmt.Sprintf("post-apply health probe warning: %v", herr))
			}
		}

		if parsedApply && applyRes.Pack.Verified != nil && !*applyRes.Pack.Verified {
			rep.Status = "unverified"
		} else {
			rep.Status = "ok"
		}
		reports = append(reports, rep)
	}

	if *asJSON {
		if jerr := printJSON(map[string]any{"pack": spec.Name, "digest": spec.Digest(), "results": reports}); jerr != nil {
			return jerr
		}
	} else {
		fmt.Printf("Pack %s (%s) apply summary:\n", spec.Name, spec.Digest())
		for _, r := range reports {
			fmt.Printf("  %-22s %-8s %s", r.Worker, r.Status, r.Platform)
			if len(r.Tools) > 0 {
				var ts []string
				for k, v := range r.Tools {
					ts = append(ts, k+"="+v)
				}
				fmt.Printf("  [%s]", strings.Join(ts, ", "))
			}
			if len(r.SeededRepos) > 0 {
				fmt.Printf("  seeded=%s", strings.Join(r.SeededRepos, ","))
			}
			if r.Error != "" {
				fmt.Printf("  ERROR: %s", r.Error)
			}
			fmt.Println()
			for _, w := range r.Warnings {
				fmt.Printf("    warning: %s\n", w)
			}
		}
	}
	if anyFailed {
		return errors.New("pack apply failed on one or more workers")
	}
	return nil
}

func resolveSSHHost(w *types.WorkerInfo) string {
	if w == nil {
		return ""
	}
	if w.DNSName != "" {
		return w.DNSName
	}
	if w.TailscaleIP != "" {
		return w.TailscaleIP
	}
	if u, err := url.Parse(w.URL); err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return w.Name
}

func locateFleetSourceDir(explicit string) string {
	if explicit != "" {
		return explicit
	}
	if exe, err := os.Executable(); err == nil {
		cand := filepath.Dir(filepath.Dir(exe))
		if _, serr := os.Stat(filepath.Join(cand, "go.mod")); serr == nil {
			return cand
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		cand := filepath.Join(home, ".gemini", "config", "plugins", "agy-fleet")
		if _, serr := os.Stat(filepath.Join(cand, "go.mod")); serr == nil {
			return cand
		}
	}
	return ""
}

func expandHomeLocal(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if s == "~" {
		if h, err := os.UserHomeDir(); err == nil {
			return h
		}
	}
	if strings.HasPrefix(s, "~/") {
		if h, err := os.UserHomeDir(); err == nil {
			return filepath.Join(h, s[2:])
		}
	}
	return s
}
