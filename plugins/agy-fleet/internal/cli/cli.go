package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"agy-fleet/internal/client"
	"agy-fleet/internal/config"
	"agy-fleet/internal/gitops"
	"agy-fleet/internal/mcp"
	"agy-fleet/internal/tailscale"
	"agy-fleet/internal/types"
	"agy-fleet/internal/worker"
)

func Run(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		printUsage()
		return nil
	}
	if args[0] == "--version" || args[0] == "version" {
		fmt.Printf("agy-fleet %s (%s/%s)\n", worker.Version, runtime.GOOS, runtime.GOARCH)
		return nil
	}

	ctx := context.Background()
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "worker":
		return runWorker(ctx, rest)
	case "mcp":
		return mcp.NewServer(os.Stdin, os.Stdout).Serve(ctx)
	case "workers":
		return runListWorkers(ctx, rest)
	case "dispatch":
		return runDispatch(ctx, rest)
	case "fanout":
		return runFanout(ctx, rest)
	case "continue":
		return runContinue(ctx, rest)
	case "wait":
		return runWait(ctx, rest)
	case "status":
		return runStatus(ctx, rest)
	case "jobs":
		return runJobs(ctx, rest)
	case "logs":
		return runLogs(ctx, rest)
	case "cancel":
		return runCancel(ctx, rest)
	case "collect":
		return runCollect(ctx, rest)
	case "cleanup":
		return runCleanup(ctx, rest)
	case "push":
		return runPush(ctx, rest)
	case "bootstrap":
		return runBootstrap(ctx, rest)
	case "pack":
		return runPack(ctx, rest)
	case "config":
		return runConfig(rest)
	default:
		return fmt.Errorf("unknown subcommand %q (run `agy-fleet --help`)", sub)
	}
}

func printUsage() {
	fmt.Print(`agy-fleet — Tailscale worker fleet for Antigravity (agy)

Usage:
  agy-fleet <command> [flags]

Coordinator commands:
  workers      Discover online Tailscale workers and probe live capacity
  dispatch     Sync repo (origin or delta bundle) and launch a remote agy job
  fanout       Schedule a batch of independent tasks across workers with slot-aware queueing
  continue     Send a follow-up turn to an existing job's conversation & worktree
  wait         Stream events and block until a job finishes (reactive wakeup friendly)
  status       Show detailed status, recent steps, diff stat, and usage for a job
  jobs         List active and recent jobs across reachable workers
  logs         Stream or replay raw NDJSON events for a job
  cancel       Cancel a running remote job
  collect      Fetch a finished job's result bundle into a local git branch
  cleanup      Remove a finished job's remote worktree, branch, and metadata
  push         Ask a worker (with origin git auth) to push a job branch to origin
  bootstrap    Cross-compile & install agy-fleet worker on a Tailscale SSH host
  pack         Manage & apply declarative environment packs across workers (list|show|init|status|apply)
  config       Initialize or inspect ~/.agy-fleet/config.json (init|show|add-worker|remove-worker)

Daemon & integration commands:
  worker       Run or manage the worker daemon (serve|install|status|stop)
  mcp          Start the stdio JSON-RPC 2.0 MCP server for Antigravity
  version      Print version info
`)
}

func runWorker(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New("usage: agy-fleet worker <serve|install|status|stop>")
	}
	switch args[0] {
	case "serve":
		return runWorkerServe(ctx, args[1:])
	case "install":
		bin, err := os.Executable()
		if err != nil {
			return err
		}
		msg, err := worker.InstallService(bin)
		if err != nil {
			return err
		}
		fmt.Println(msg)
		return nil
	case "stop":
		msg, err := worker.StopService()
		if err != nil {
			return err
		}
		fmt.Println(msg)
		return nil
	case "status":
		fmt.Println(worker.ServiceStatus())
		return nil
	case "apply-pack":
		return runWorkerApplyPack(ctx, args[1:])
	default:
		return fmt.Errorf("unknown worker subcommand %q", args[0])
	}
}

func runWorkerServe(ctx context.Context, args []string) error {
	cfg, err := config.LoadWorkerConfig()
	if err != nil {
		return err
	}
	fs := flag.NewFlagSet("worker serve", flag.ContinueOnError)
	fs.StringVar(&cfg.Bind, "bind", cfg.Bind, "Address to bind (default: Tailscale IPv4:port, fallback 127.0.0.1:port)")
	fs.IntVar(&cfg.Port, "port", cfg.Port, "Port to listen on when --bind is empty")
	fs.StringVar(&cfg.Name, "name", cfg.Name, "Worker display name")
	var tagsCSV string
	fs.StringVar(&tagsCSV, "tags", strings.Join(cfg.Tags, ","), "Comma-separated capability tags (e.g. linux,gpu,docker)")
	fs.IntVar(&cfg.MaxConcurrentJobs, "max-jobs", cfg.MaxConcurrentJobs, "Maximum concurrent agy jobs")
	fs.StringVar(&cfg.Token, "token", cfg.Token, "Shared bearer token (or set AGY_FLEET_TOKEN)")
	var usersCSV string
	fs.StringVar(&usersCSV, "allowed-users", strings.Join(cfg.AllowedUsers, ","), "Comma-separated Tailscale user logins allowed via `tailscale serve` loopback")
	fs.StringVar(&cfg.DataDir, "data-dir", cfg.DataDir, "Worker data directory (bare mirrors, worktrees, job logs)")
	fs.StringVar(&cfg.AgyBin, "agy-bin", cfg.AgyBin, "Path to agy executable")
	fs.BoolVar(&cfg.AllowSetupScripts, "allow-setup-scripts", cfg.AllowSetupScripts, "Allow jobs to run setup commands / .agents/environment.json")
	fs.BoolVar(&cfg.InsecureNoAuth, "insecure-no-auth", cfg.InsecureNoAuth, "Disable authentication (ONLY for local tests or strict Tailscale ACLs)")
	fs.BoolVar(&cfg.AllowPublicBind, "allow-public-bind", cfg.AllowPublicBind, "Allow binding 0.0.0.0 or non-Tailscale/non-loopback interfaces")
	if helped, err := parseFlags(fs, args); helped || err != nil {
		return err
	}

	if tagsCSV != "" {
		cfg.Tags = splitCSV(tagsCSV)
	}
	if usersCSV != "" {
		cfg.AllowedUsers = splitCSV(usersCSV)
	}

	if !cfg.InsecureNoAuth && cfg.Token == "" && len(cfg.AllowedUsers) == 0 {
		return errors.New("refusing to start worker without auth: configure --token / worker.json token, --allowed-users (with tailscale serve), or pass --insecure-no-auth")
	}

	bindAddr := cfg.Bind
	if bindAddr == "" {
		tsIP, err := tailscale.SelfIPv4(ctx)
		if err != nil || tsIP == "" {
			return fmt.Errorf("could not detect Tailscale IPv4 address (%v); ensure Tailscale is running or pass --bind 127.0.0.1:%d explicitly (e.g. with tailscale serve)", err, cfg.Port)
		}
		bindAddr = fmt.Sprintf("%s:%d", tsIP, cfg.Port)
	}
	if err := validateBindAddress(bindAddr, cfg.AllowPublicBind); err != nil {
		return err
	}

	srv, err := worker.NewServer(cfg)
	if err != nil {
		return err
	}
	gcCtx, gcCancel := context.WithCancel(ctx)
	defer gcCancel()
	srv.Manager().StartGC(gcCtx)

	httpSrv := &http.Server{
		Addr:              bindAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}

	ln, err := net.Listen("tcp", bindAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", bindAddr, err)
	}

	errCh := make(chan error, 1)
	go func() {
		fmt.Fprintf(os.Stderr, "agy-fleet worker %q listening on http://%s (data=%s, max_jobs=%d)\n", cfg.Name, ln.Addr().String(), cfg.DataDir, cfg.MaxConcurrentJobs)
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	select {
	case <-ctx.Done():
	case <-sigCh:
	case err := <-errCh:
		return err
	}

	shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	srv.Manager().Shutdown(shutCtx)
	return httpSrv.Shutdown(shutCtx)
}

func validateBindAddress(addr string, allowPublic bool) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid bind address %q: %w", addr, err)
	}
	if allowPublic {
		return nil
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		return fmt.Errorf("refusing to bind wildcard address %q without --allow-public-bind (bind a Tailscale 100.x IP or 127.0.0.1 for tailscale serve)", addr)
	}
	if strings.EqualFold(host, "localhost") {
		return nil
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return fmt.Errorf("bind host %q is not an IP address (pass --allow-public-bind to override)", host)
	}
	if ip.IsLoopback() || tailscale.IsTailscaleIP(ip) {
		return nil
	}
	return fmt.Errorf("refusing to bind non-Tailscale/non-loopback IP %q without --allow-public-bind", host)
}

func runListWorkers(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("workers", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	workers := client.New(cfg).DiscoverWorkers(ctx)
	if *asJSON {
		return printJSON(workers)
	}
	if len(workers) == 0 {
		fmt.Println("No workers found. Run `agy-fleet bootstrap <tailscale-host>` or `agy-fleet config add-worker <name> <url>`.")
		return nil
	}
	staticNames := make(map[string]bool)
	for _, w := range workers {
		if w.Source == "static" {
			staticNames[strings.ToLower(w.Name)] = true
		}
	}
	var shadowed []string
	tw := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "NAME\tSOURCE\tTRUST\tSTATE\tOS/ARCH\tJOBS\tPACK\tGPU\tTAGS\tORIGIN_GIT\tURL")
	for _, w := range workers {
		source := w.Source
		if source == "" {
			source = "-"
		}
		if w.Source == "tag" && staticNames[strings.ToLower(w.Name)] {
			shadowed = append(shadowed, w.Name)
		}
		trust := "untrusted"
		if w.Trusted {
			trust = "trusted"
		}
		if !w.Reachable || w.Health == nil {
			state := "unreachable"
			if !w.Online {
				state = "offline"
			}
			fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t-\t-\t-\t-\t-\t-\t%s (%s)\n", w.Name, source, trust, state, w.URL, w.Error)
			continue
		}
		h := w.Health
		state := "ready"
		if w.Trusted && h.AuthRequired && h.OS == "" {
			state = "auth_failed"
		} else if w.Source == "tag" && w.AuthToken == "" && strings.HasPrefix(w.URL, "http://") {
			state = "no_token"
		}
		osArch := "-"
		if h.OS != "" || h.Arch != "" {
			osArch = h.OS + "/" + h.Arch
		}
		jobsCol := "-"
		if h.MaxConcurrentJobs > 0 {
			jobsCol = fmt.Sprintf("%d/%d", h.ActiveJobs, h.MaxConcurrentJobs)
		}
		packCol := "-"
		if h.Pack != nil && h.Pack.Name != "" {
			shortDig := strings.TrimPrefix(h.Pack.Digest, "sha256:")
			if len(shortDig) > 8 {
				shortDig = shortDig[:8]
			}
			if shortDig != "" {
				packCol = h.Pack.Name + "@" + shortDig
			} else {
				packCol = h.Pack.Name
			}
		}
		gpu := h.GPU
		if gpu == "" && h.Metal {
			gpu = "Metal"
		} else if gpu == "" {
			gpu = "-"
		}
		allTags := dedupeLowerStrings(append(append([]string(nil), h.Tags...), h.Toolchains...))
		tags := strings.Join(allTags, ",")
		if tags == "" {
			tags = "-"
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%v\t%s\n",
			w.Name, source, trust, state, osArch, jobsCol, packCol, gpu, tags, h.OriginGitAuth, w.URL)
	}
	if err := tw.Flush(); err != nil {
		return err
	}
	for _, name := range shadowed {
		fmt.Fprintf(os.Stderr, "note: static worker %q takes precedence over the tagged peer with the same name; target the tagged peer by DNS name or Tailscale IP.\n", name)
	}
	return nil
}

func runDispatch(ctx context.Context, args []string) error {
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	fs := flag.NewFlagSet("dispatch", flag.ContinueOnError)
	workerName := fs.String("worker", "auto", "Worker name, URL, or 'auto'")
	reqPack := fs.String("pack", "", "Required applied environment pack name")
	tagsCSV := fs.String("tags", "", "Required capability tags (comma-separated)")
	reqOS := fs.String("os", "", "Required worker OS (linux|darwin)")
	reqGPU := fs.Bool("gpu", false, "Require GPU or Metal acceleration")
	minMemMB := fs.Int64("min-memory-mb", 0, "Minimum worker memory in MiB")
	repoDir := fs.String("repo", ".", "Local git repository path")
	prompt := fs.String("prompt", "", "Task prompt for the remote agy worker")
	promptFile := fs.String("prompt-file", "", "Read task prompt from file")
	syncMode := fs.String("sync", cfg.DefaultSyncMode, "Repo sync mode: auto, origin, or bundle")
	includeDirty := fs.Bool("include-dirty", false, "Apply uncommitted local diff on top of worker worktree")
	model := fs.String("model", "", "Override agy model on worker")
	effort := fs.String("effort", "", "Override reasoning effort on worker")
	mode := fs.String("mode", "", "Agent execution mode (accept-edits, auto, plan)")
	sandbox := fs.Bool("sandbox", false, "Run remote agy in sandbox mode")
	dangerous := fs.Bool("dangerously-skip-permissions", cfg.DefaultDangerously, "Auto-approve tool permissions in remote worktree")
	jsonSchema := fs.String("json-schema", "", "Optional JSON schema for structured output")
	setupCmd := fs.String("setup", "", "Optional setup command to run in fresh worktree")
	runEnvSetup := fs.Bool("env-setup", false, "Run .agents/environment.json install command if present")
	timeoutStr := fs.String("timeout", fmt.Sprintf("%ds", cfg.DefaultTimeoutSec), "Job timeout duration (e.g. 30m)")
	noAutoCommit := fs.Bool("no-auto-commit", false, "Do not auto-commit dirty files at end of worker turn")
	wait := fs.Bool("wait", false, "Wait and stream events until job completes")
	collect := fs.Bool("collect", false, "Collect resulting commits into local branch after waiting")
	cleanup := fs.Bool("cleanup", false, "Delete remote job worktree after collecting")
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args); helped || err != nil {
		return err
	}

	pText := *prompt
	if *promptFile != "" {
		b, err := os.ReadFile(*promptFile)
		if err != nil {
			return err
		}
		pText = string(b)
	}
	if strings.TrimSpace(pText) == "" {
		return errors.New("--prompt or --prompt-file is required")
	}

	timeoutDur, err := parsePositiveTimeout(*timeoutStr)
	if err != nil {
		return err
	}

	repoInfo, err := gitops.InspectLocalRepo(ctx, *repoDir)
	if err != nil {
		return err
	}

	cl := client.New(cfg)
	w, err := cl.SelectWorkerWithSelector(ctx, types.WorkerSelector{
		Name:        *workerName,
		Pack:        *reqPack,
		Tags:        splitCSV(*tagsCSV),
		OS:          *reqOS,
		RequireGPU:  *reqGPU,
		MinMemoryMB: *minMemMB,
	}, repoInfo.RepoKey)
	if err != nil {
		return err
	}

	syncUsed, err := cl.SyncRepo(ctx, w, repoInfo, *syncMode)
	if err != nil {
		return fmt.Errorf("sync repo %s to %s: %w", repoInfo.RepoKey, w.Name, err)
	}

	var dirtyPatch string
	if *includeDirty && repoInfo.IsDirty {
		dirtyPatch, err = gitops.CreateDirtyPatch(ctx, repoInfo.RootDir)
		if err != nil {
			return err
		}
	}

	autoCommit := !*noAutoCommit
	rec, err := cl.CreateJob(ctx, w, types.CreateJobRequest{
		RepoKey:                    repoInfo.RepoKey,
		BaseSHA:                    repoInfo.HeadSHA,
		DirtyPatch:                 dirtyPatch,
		Prompt:                     pText,
		Model:                      *model,
		Effort:                     *effort,
		Mode:                       *mode,
		Sandbox:                    *sandbox,
		DangerouslySkipPermissions: *dangerous,
		JSONSchema:                 *jsonSchema,
		SetupCommand:               *setupCmd,
		RunEnvSetup:                *runEnvSetup,
		TimeoutSeconds:             int(timeoutDur.Seconds()),
		AutoCommit:                 &autoCommit,
	})
	if err != nil {
		return err
	}

	if !*asJSON {
		fmt.Fprintf(os.Stderr, "dispatched %s on %s (repo=%s sync=%s branch=%s)\n", rec.JobID, w.Name, repoInfo.RepoKey, syncUsed, rec.Branch)
	}

	if !*wait && !*collect {
		if *asJSON {
			return printJSON(map[string]any{"job": rec, "worker": w.Name, "sync_mode": syncUsed})
		}
		fmt.Printf("job_id=%s worker=%s status=%s\n", rec.JobID, w.Name, rec.Status)
		return nil
	}

	return finishWaitAndCollect(ctx, cl, w, rec.JobID, repoInfo.RootDir, *collect, *cleanup, *asJSON)
}

func runContinue(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet continue <job-id> --prompt \"...\" [--worker <name>] [--wait] [--collect]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	fs := flag.NewFlagSet("continue", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name (auto-located if omitted)")
	prompt := fs.String("prompt", "", "Follow-up prompt")
	repoDir := fs.String("repo", ".", "Local git repo path for --collect")
	model := fs.String("model", "", "Override agy model")
	effort := fs.String("effort", "", "Override reasoning effort")
	mode := fs.String("mode", "", "Agent execution mode")
	sandbox := fs.Bool("sandbox", false, "Run in sandbox mode")
	dangerous := fs.Bool("dangerously-skip-permissions", cfg.DefaultDangerously, "Auto-approve tool permissions")
	timeoutStr := fs.String("timeout", fmt.Sprintf("%ds", cfg.DefaultTimeoutSec), "Turn timeout duration")
	wait := fs.Bool("wait", false, "Wait until turn finishes")
	collect := fs.Bool("collect", false, "Collect commits after waiting")
	cleanup := fs.Bool("cleanup", false, "Cleanup remote worktree after collecting")
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	if strings.TrimSpace(*prompt) == "" {
		return errors.New("--prompt is required")
	}
	timeoutDur, err := parsePositiveTimeout(*timeoutStr)
	if err != nil {
		return err
	}

	cl := client.New(cfg)
	w, _, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	rec, err := cl.ContinueJob(ctx, w, jobID, types.ContinueJobRequest{
		Prompt:                     *prompt,
		Model:                      *model,
		Effort:                     *effort,
		Mode:                       *mode,
		Sandbox:                    *sandbox,
		DangerouslySkipPermissions: *dangerous,
		TimeoutSeconds:             int(timeoutDur.Seconds()),
	})
	if err != nil {
		return err
	}

	if !*wait && !*collect {
		if *asJSON {
			return printJSON(rec)
		}
		fmt.Printf("continued %s on %s (turn=%d status=%s)\n", rec.JobID, w.Name, rec.TurnCount, rec.Status)
		return nil
	}
	return finishWaitAndCollect(ctx, cl, w, rec.JobID, *repoDir, *collect, *cleanup, *asJSON)
}

func runWait(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet wait <job-id> [--worker <name>] [--collect] [--cleanup] [--json]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	fs := flag.NewFlagSet("wait", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name (auto-located if omitted)")
	repoDir := fs.String("repo", ".", "Local git repo path for --collect")
	collect := fs.Bool("collect", false, "Collect resulting commits into local branch")
	cleanup := fs.Bool("cleanup", false, "Delete remote job worktree after collecting")
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	w, _, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	return finishWaitAndCollect(ctx, cl, w, jobID, *repoDir, *collect, *cleanup, *asJSON)
}

func finishWaitAndCollect(ctx context.Context, cl *client.Client, w *types.WorkerInfo, jobID, repoDir string, collect, cleanup, asJSON bool) error {
	var onEvent func([]byte)
	if !asJSON {
		onEvent = func(raw []byte) {
			var ev struct {
				Event      string `json:"event"`
				Status     string `json:"status"`
				StepUpdate *struct {
					StepType string `json:"step_type"`
					State    string `json:"state"`
					ToolName string `json:"tool_name"`
				} `json:"step_update"`
			}
			if json.Unmarshal(raw, &ev) != nil {
				return
			}
			if ev.Event == "step_update" && ev.StepUpdate != nil && ev.StepUpdate.StepType == "tool" && ev.StepUpdate.State == "DONE" {
				fmt.Fprintf(os.Stderr, "[%s/%s] tool: %s\n", w.Name, jobID, ev.StepUpdate.ToolName)
			} else if ev.Event == "fleet_setup" {
				fmt.Fprintf(os.Stderr, "[%s/%s] setup running...\n", w.Name, jobID)
			} else if ev.Event == "fleet_done" {
				fmt.Fprintf(os.Stderr, "[%s/%s] finished: %s\n", w.Name, jobID, ev.Status)
			}
		}
	}

	rec, err := cl.WaitForJob(ctx, w, jobID, onEvent)
	if err != nil {
		return err
	}

	var colSummary *gitops.CollectSummary
	if collect && rec.Status == types.JobStatusDone {
		repoInfo, rerr := gitops.InspectLocalRepo(ctx, repoDir)
		if rerr != nil {
			return rerr
		}
		colSummary, err = cl.CollectJob(ctx, w, jobID, repoInfo.RootDir, rec.Branch, false)
		if err != nil {
			return err
		}
		if cleanup {
			_ = cl.DeleteJob(ctx, w, jobID)
		}
	}

	if asJSON {
		out := map[string]any{"job": rec, "worker": w.Name}
		if colSummary != nil {
			out["collected"] = colSummary
		}
		if err := printJSON(out); err != nil {
			return err
		}
	} else {
		printJobSummary(rec, colSummary)
	}

	if rec.Status != types.JobStatusDone {
		return fmt.Errorf("job %s ended with status %s: %s", rec.JobID, rec.Status, rec.Error)
	}
	return nil
}

func printJobSummary(rec *types.JobRecord, col *gitops.CollectSummary) {
	fmt.Printf("Job:          %s (%s)\n", rec.JobID, rec.Status)
	fmt.Printf("Worker:       %s\n", rec.WorkerName)
	fmt.Printf("Repo/Branch:  %s @ %s\n", rec.RepoKey, rec.Branch)
	if rec.ConversationID != "" {
		fmt.Printf("Conversation: %s (turns=%d)\n", rec.ConversationID, rec.TurnCount)
	}
	if rec.DurationSeconds > 0 {
		fmt.Printf("Duration:     %.1fs (tokens=%d)\n", rec.DurationSeconds, rec.Usage.TotalTokens)
	}
	if rec.CommitsAhead > 0 {
		fmt.Printf("Commits:      +%d (head=%s)\n", rec.CommitsAhead, shortSHA(rec.HeadSHA))
	}
	if rec.DiffStat != "" {
		fmt.Printf("Diff stat:\n%s\n", rec.DiffStat)
	}
	if rec.Response != "" {
		fmt.Printf("\nResponse:\n%s\n", strings.TrimSpace(rec.Response))
	}
	if rec.Error != "" {
		fmt.Printf("\nError: %s\n", rec.Error)
	}
	if rec.StderrTail != "" && rec.Status != types.JobStatusDone {
		fmt.Printf("\nStderr tail:\n%s\n", rec.StderrTail)
	}
	if col != nil {
		if col.HasCommits {
			fmt.Printf("\nCollected local branch: %s (%s)\n%s\n", col.Branch, shortSHA(col.HeadSHA), col.CommitLog)
		} else {
			fmt.Println("\nCollected: worker produced no new commits.")
		}
	}
}

func runStatus(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet status <job-id> [--worker <name>] [--json]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name")
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	_, rec, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(rec)
	}
	printJobSummary(rec, nil)
	return nil
}

func runJobs(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("jobs", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Filter by worker name")
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	var workers []types.WorkerInfo
	if *workerName != "" {
		w, err := cl.SelectWorker(ctx, *workerName, nil, "", "")
		if err != nil {
			return err
		}
		workers = []types.WorkerInfo{*w}
	} else {
		workers = cl.DiscoverWorkers(ctx)
	}
	var all []types.JobRecord
	var listErrs []string
	for i := range workers {
		if !workers[i].Reachable || !workers[i].Trusted {
			continue
		}
		jobs, err := cl.ListJobs(ctx, &workers[i])
		if err != nil {
			listErrs = append(listErrs, fmt.Sprintf("%s: %v", workers[i].Name, err))
			continue
		}
		all = append(all, jobs...)
	}
	if len(listErrs) > 0 && !*asJSON {
		for _, e := range listErrs {
			fmt.Fprintf(os.Stderr, "warning: list jobs failed on %s\n", e)
		}
	}
	if *asJSON {
		return printJSON(all)
	}
	if len(all) == 0 {
		if len(listErrs) > 0 {
			return fmt.Errorf("failed to list jobs: %s", strings.Join(listErrs, "; "))
		}
		fmt.Println("No jobs found.")
		return nil
	}
	tw := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "JOB_ID\tWORKER\tSTATUS\tREPO\tCOMMITS\tTOKENS\tUPDATED")
	for _, j := range all {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t+%d\t%d\t%s\n",
			j.JobID, j.WorkerName, j.Status, j.RepoKey, j.CommitsAhead, j.Usage.TotalTokens, j.UpdatedAt.Format(time.RFC3339))
	}
	return tw.Flush()
}

func runLogs(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet logs <job-id> [--worker <name>]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	fs := flag.NewFlagSet("logs", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	w, _, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	_, err = cl.StreamAllEvents(ctx, w, jobID, func(line []byte) {
		fmt.Println(string(line))
	})
	return err
}

func runCancel(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet cancel <job-id> [--worker <name>]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	fs := flag.NewFlagSet("cancel", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	w, _, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	rec, err := cl.CancelJob(ctx, w, jobID)
	if err != nil {
		return err
	}
	fmt.Printf("cancelled %s on %s (status=%s)\n", rec.JobID, w.Name, rec.Status)
	return nil
}

func runCollect(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet collect <job-id> [--worker <name>] [--repo .] [--branch ...] [--force] [--cleanup] [--json]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	fs := flag.NewFlagSet("collect", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name")
	repoDir := fs.String("repo", ".", "Local git repository path")
	branch := fs.String("branch", "", "Local target branch (default: fleet/<job-id>)")
	force := fs.Bool("force", false, "Allow overwriting an existing non-fleet/* local branch")
	cleanup := fs.Bool("cleanup", false, "Remove remote job worktree after collecting")
	asJSON := fs.Bool("json", false, "Output JSON")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	repoInfo, err := gitops.InspectLocalRepo(ctx, *repoDir)
	if err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	w, _, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	summary, err := cl.CollectJob(ctx, w, jobID, repoInfo.RootDir, *branch, *force)
	if err != nil {
		return err
	}
	if *cleanup {
		_ = cl.DeleteJob(ctx, w, jobID)
	}
	if *asJSON {
		return printJSON(summary)
	}
	if !summary.HasCommits {
		fmt.Println("Worker produced no new commits.")
		return nil
	}
	fmt.Printf("Imported branch %s (%s)\n%s\n\n%s\n", summary.Branch, shortSHA(summary.HeadSHA), summary.CommitLog, summary.DiffStat)
	return nil
}

func runCleanup(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet cleanup <job-id> [--worker <name>]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	fs := flag.NewFlagSet("cleanup", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	w, _, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	if err := cl.DeleteJob(ctx, w, jobID); err != nil {
		return err
	}
	fmt.Printf("cleaned up %s on %s\n", jobID, w.Name)
	return nil
}

func runPush(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet push <job-id> [--worker <name>] [--remote ...] [--branch ...]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	jobID := args[0]
	fs := flag.NewFlagSet("push", flag.ContinueOnError)
	workerName := fs.String("worker", "", "Worker name")
	remoteURL := fs.String("remote", "", "Optional target remote URL (defaults to origin)")
	branch := fs.String("branch", "", "Optional branch name")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	cl := client.New(cfg)
	w, _, err := cl.FindJobWorker(ctx, *workerName, jobID)
	if err != nil {
		return err
	}
	if err := cl.PushJob(ctx, w, jobID, *remoteURL, *branch); err != nil {
		return err
	}
	fmt.Printf("pushed %s from %s\n", jobID, w.Name)
	return nil
}

func runBootstrap(ctx context.Context, args []string) error {
	const usage = "usage: agy-fleet bootstrap <ssh-host> [--name <name>] [--tags linux,gpu] [--port 7420] [--max-jobs 2] [--allow-setup-scripts] [--serve]"
	if len(args) == 0 {
		return errors.New(usage)
	}
	if isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sshHost := args[0]
	if strings.HasPrefix(sshHost, "-") {
		return fmt.Errorf("invalid ssh host %q (must not start with '-')", sshHost)
	}
	fs := flag.NewFlagSet("bootstrap", flag.ContinueOnError)
	name := fs.String("name", "", "Worker display name (defaults to remote hostname)")
	tagsCSV := fs.String("tags", "", "Comma-separated capability tags")
	port := fs.Int("port", types.DefaultPort, "Worker daemon port")
	maxJobs := fs.Int("max-jobs", types.DefaultMaxJobs, "Max concurrent jobs on worker")
	allowSetup := fs.Bool("allow-setup-scripts", false, "Allow repo setup commands on this worker")
	useServe := fs.Bool("serve", false, "Bind 127.0.0.1 and configure `tailscale serve --bg <port>`")
	srcDir := fs.String("src", "", "Path to agy-fleet Go source directory (auto-detected if omitted)")
	if helped, err := parseFlags(fs, args[1:]); helped || err != nil {
		return err
	}

	// Generate a per-worker unique token so each worker has isolated credentials.
	workerTok, err := config.GenerateToken()
	if err != nil {
		return err
	}
	coordCfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}

	// 1. Detect remote OS, arch, hostname, agy path, and Tailscale IP via login shell over SSH.
	probeScript := `uname -s -m; hostname -s; bash -lc 'command -v agy || find "$HOME/.local/bin" /opt/homebrew/bin /usr/local/bin -maxdepth 1 -name agy 2>/dev/null | head -n 1' 2>/dev/null || true; (command -v tailscale || echo /usr/local/bin/tailscale) | xargs -I{} sh -c '"{}" ip -4 2>/dev/null | head -n 1' || true`
	probeOut, err := exec.CommandContext(ctx, "ssh", "--", sshHost, probeScript).Output()
	if err != nil {
		return fmt.Errorf("ssh %s probe failed: %w", sshHost, err)
	}
	lines := strings.Split(strings.TrimRight(string(probeOut), "\r\n"), "\n")
	if len(lines) < 1 {
		return fmt.Errorf("unexpected probe output from %s", sshHost)
	}
	fields := strings.Fields(strings.TrimSpace(lines[0]))
	if len(fields) < 2 {
		return fmt.Errorf("unexpected uname output: %q", lines[0])
	}
	goos := strings.ToLower(fields[0])
	goarch := mapArch(fields[1])
	remoteHost := sshHost
	if len(lines) >= 2 && strings.TrimSpace(lines[1]) != "" {
		remoteHost = strings.TrimSpace(lines[1])
	}
	remoteAgy := "agy"
	if len(lines) >= 3 && strings.TrimSpace(lines[2]) != "" {
		remoteAgy = strings.TrimSpace(lines[2])
	}
	remoteTSIP := ""
	if len(lines) >= 4 {
		remoteTSIP = strings.TrimSpace(lines[3])
	}
	workerName := *name
	if workerName == "" {
		workerName = remoteHost
	}

	// 2. Locate source or cross-compile static Go binary.
	modDir := *srcDir
	if modDir == "" {
		if exe, eerr := os.Executable(); eerr == nil {
			cand := filepath.Dir(filepath.Dir(exe))
			if _, serr := os.Stat(filepath.Join(cand, "go.mod")); serr == nil {
				modDir = cand
			}
		}
	}
	if modDir == "" {
		if home, herr := os.UserHomeDir(); herr == nil {
			cand := filepath.Join(home, ".gemini", "config", "plugins", "agy-fleet")
			if _, serr := os.Stat(filepath.Join(cand, "go.mod")); serr == nil {
				modDir = cand
			}
		}
	}
	if modDir == "" {
		return errors.New("could not locate agy-fleet go.mod (pass --src <dir>)")
	}

	tmpBin, err := os.CreateTemp("", "agy-fleet-build-*")
	if err != nil {
		return err
	}
	binPath := tmpBin.Name()
	_ = tmpBin.Close()
	defer os.Remove(binPath)

	fmt.Fprintf(os.Stderr, "building static binary for %s/%s...\n", goos, goarch)
	buildCmd := exec.CommandContext(ctx, "go", "build", "-trimpath", "-ldflags=-s -w", "-o", binPath, "./cmd/agy-fleet")
	buildCmd.Dir = modDir
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS="+goos, "GOARCH="+goarch)
	if out, err := buildCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("go build failed: %s (%w)", strings.TrimSpace(string(out)), err)
	}

	// 3. Upload binary and worker.json over SSH.
	if out, err := exec.CommandContext(ctx, "ssh", "--", sshHost, "mkdir -p ~/.agy-fleet/bin && chmod 700 ~/.agy-fleet").CombinedOutput(); err != nil {
		return fmt.Errorf("remote mkdir failed: %s (%w)", strings.TrimSpace(string(out)), err)
	}
	if out, err := exec.CommandContext(ctx, "scp", "--", binPath, sshHost+":~/.agy-fleet/bin/agy-fleet.new").CombinedOutput(); err != nil {
		return fmt.Errorf("scp binary failed: %s (%w)", strings.TrimSpace(string(out)), err)
	}

	wcfg := config.WorkerConfig{
		Name:              workerName,
		Port:              *port,
		Token:             workerTok,
		Tags:              splitCSV(*tagsCSV),
		MaxConcurrentJobs: *maxJobs,
		AgyBin:            remoteAgy,
		AllowSetupScripts: *allowSetup,
	}
	if *useServe {
		wcfg.Bind = fmt.Sprintf("127.0.0.1:%d", *port)
	} else if remoteTSIP != "" {
		wcfg.Bind = fmt.Sprintf("%s:%d", remoteTSIP, *port)
	}
	cfgBytes, _ := json.MarshalIndent(wcfg, "", "  ")
	cfgBytes = append(cfgBytes, '\n')

	writeCfgCmd := exec.CommandContext(ctx, "ssh", "--", sshHost, "umask 077 && cat > ~/.agy-fleet/worker.json && chmod 755 ~/.agy-fleet/bin/agy-fleet.new && mv ~/.agy-fleet/bin/agy-fleet.new ~/.agy-fleet/bin/agy-fleet && ~/.agy-fleet/bin/agy-fleet worker install")
	writeCfgCmd.Stdin = strings.NewReader(string(cfgBytes))
	if out, err := writeCfgCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("remote install failed: %s (%w)", strings.TrimSpace(string(out)), err)
	}

	if goos == "linux" {
		if out, err := exec.CommandContext(ctx, "ssh", "--", sshHost, "loginctl enable-linger \"$USER\"").CombinedOutput(); err != nil {
			fmt.Fprintf(os.Stderr, "warning: could not enable systemd linger on %s (daemon may stop on logout): %s\n", sshHost, strings.TrimSpace(string(out)))
		}
	}

	workerURL := fmt.Sprintf("http://%s:%d", sshHost, *port)
	if *useServe {
		if out, err := exec.CommandContext(ctx, "ssh", "--", sshHost, fmt.Sprintf("tailscale serve --bg %d", *port)).CombinedOutput(); err != nil {
			fmt.Fprintf(os.Stderr, "warning: tailscale serve failed (run manually on host): %s\n", strings.TrimSpace(string(out)))
		}
		workerURL = "https://" + sshHost
	} else if remoteTSIP != "" {
		workerURL = fmt.Sprintf("http://%s:%d", remoteTSIP, *port)
	}

	// Register worker + its per-worker token in local coordinator config.
	updated := false
	for i := range coordCfg.Workers {
		if strings.EqualFold(coordCfg.Workers[i].Name, workerName) {
			coordCfg.Workers[i].URL = workerURL
			coordCfg.Workers[i].Token = workerTok
			updated = true
			break
		}
	}
	if !updated {
		coordCfg.Workers = append(coordCfg.Workers, config.StaticWorkerEntry{
			Name:  workerName,
			URL:   workerURL,
			Token: workerTok,
		})
	}
	if err := config.SaveCoordinatorConfig(coordCfg); err != nil {
		fmt.Fprintf(os.Stderr, "warning: worker installed but failed to save local config: %v\n", err)
	}

	fmt.Printf("Bootstrapped agy-fleet worker %q on %s (%s/%s, url=%s). Run `agy-fleet workers` to verify.\n", workerName, sshHost, goos, goarch, workerURL)
	return nil
}

func runConfig(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: agy-fleet config <init|show|add-worker|remove-worker>")
	}
	switch args[0] {
	case "init":
		tok, cfg, err := config.EnsureCoordinatorToken()
		if err != nil {
			return err
		}
		p, _ := config.CoordinatorConfigPath()
		fmt.Printf("Initialized %s (token prefix: %s..., default_port=%d)\n", p, tok[:min(12, len(tok))], cfg.DefaultPort)
		return nil
	case "show":
		cfg, err := config.LoadCoordinatorConfig()
		if err != nil {
			return err
		}
		redacted := *cfg
		if redacted.Token != "" {
			redacted.Token = redacted.Token[:min(10, len(redacted.Token))] + "...(redacted)"
		}
		for i := range redacted.Workers {
			if redacted.Workers[i].Token != "" {
				redacted.Workers[i].Token = "...(redacted)"
			}
		}
		return printJSON(redacted)
	case "add-worker":
		if len(args) < 3 {
			return errors.New("usage: agy-fleet config add-worker <name> <url> [--token <tok>]")
		}
		wName, wURL := args[1], args[2]
		fs := flag.NewFlagSet("add-worker", flag.ContinueOnError)
		tok := fs.String("token", "", "Optional worker-specific bearer token")
		if helped, err := parseFlags(fs, args[3:]); helped || err != nil {
			return err
		}
		cfg, err := config.LoadCoordinatorConfig()
		if err != nil {
			return err
		}
		updated := false
		for i := range cfg.Workers {
			if strings.EqualFold(cfg.Workers[i].Name, wName) {
				cfg.Workers[i].URL = wURL
				cfg.Workers[i].Token = *tok
				updated = true
				break
			}
		}
		if !updated {
			cfg.Workers = append(cfg.Workers, config.StaticWorkerEntry{Name: wName, URL: wURL, Token: *tok})
		}
		if err := config.SaveCoordinatorConfig(cfg); err != nil {
			return err
		}
		fmt.Printf("Saved worker %q -> %s\n", wName, wURL)
		return nil
	case "remove-worker":
		if len(args) < 2 {
			return errors.New("usage: agy-fleet config remove-worker <name>")
		}
		wName := args[1]
		cfg, err := config.LoadCoordinatorConfig()
		if err != nil {
			return err
		}
		var kept []config.StaticWorkerEntry
		for _, w := range cfg.Workers {
			if !strings.EqualFold(w.Name, wName) {
				kept = append(kept, w)
			}
		}
		cfg.Workers = kept
		if err := config.SaveCoordinatorConfig(cfg); err != nil {
			return err
		}
		fmt.Printf("Removed worker %q\n", wName)
		return nil
	default:
		return fmt.Errorf("unknown config subcommand %q", args[0])
	}
}

func parseFlags(fs *flag.FlagSet, args []string) (bool, error) {
	err := fs.Parse(args)
	if errors.Is(err, flag.ErrHelp) {
		return true, nil
	}
	return false, err
}

func isHelpFlag(s string) bool {
	return s == "-h" || s == "--help" || s == "help"
}

func parsePositiveTimeout(raw string) (time.Duration, error) {
	d, err := time.ParseDuration(raw)
	if err != nil {
		return 0, fmt.Errorf("invalid --timeout %q: %w", raw, err)
	}
	if d < time.Second {
		return 0, fmt.Errorf("invalid --timeout %q: must be at least 1s", raw)
	}
	return d, nil
}

func mapArch(m string) string {
	switch strings.ToLower(m) {
	case "x86_64", "amd64":
		return "amd64"
	case "aarch64", "arm64":
		return "arm64"
	default:
		return m
	}
}

func splitCSV(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if t := strings.TrimSpace(p); t != "" {
			out = append(out, t)
		}
	}
	return out
}

func dedupeLowerStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		t := strings.TrimSpace(raw)
		k := strings.ToLower(t)
		if t == "" || seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, t)
	}
	return out
}

func shortSHA(s string) string {
	if len(s) > 10 {
		return s[:10]
	}
	return s
}

func printJSON(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
