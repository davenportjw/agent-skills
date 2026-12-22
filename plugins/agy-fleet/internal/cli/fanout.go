package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
	"text/tabwriter"

	"agy-fleet/internal/client"
	"agy-fleet/internal/config"
	"agy-fleet/internal/types"
)

type stringSliceFlag []string

func (f *stringSliceFlag) String() string {
	return strings.Join(*f, ", ")
}

func (f *stringSliceFlag) Set(val string) error {
	*f = append(*f, val)
	return nil
}

type fanoutManifest struct {
	BatchID        string             `json:"batch_id,omitempty"`
	RepoPath       string             `json:"repo_path,omitempty"`
	Pack           string             `json:"pack,omitempty"`
	Tags           []string           `json:"tags,omitempty"`
	OS             string             `json:"os,omitempty"`
	GPU            bool               `json:"gpu,omitempty"`
	MinMemoryMB    int64              `json:"min_memory_mb,omitempty"`
	SyncMode       string             `json:"sync_mode,omitempty"`
	Model          string             `json:"model,omitempty"`
	Effort         string             `json:"effort,omitempty"`
	Mode           string             `json:"mode,omitempty"`
	TimeoutSeconds int                `json:"timeout_seconds,omitempty"`
	Tasks          []types.FanoutTask `json:"tasks"`
}

func runFanout(ctx context.Context, args []string) error {
	cfg, err := config.LoadCoordinatorConfig()
	if err != nil {
		return err
	}
	fs := flag.NewFlagSet("fanout", flag.ContinueOnError)
	filePath := fs.String("file", "", "Path to JSON task list/manifest (or '-' for stdin)")
	var inlineTasks stringSliceFlag
	fs.Var(&inlineTasks, "task", "Inline task prompt (repeatable; prefix with 'id::prompt' to name a task)")
	batchID := fs.String("batch", "", "Optional batch identifier (default: auto-generated)")
	repoDir := fs.String("repo", ".", "Default local git repository path")
	reqPack := fs.String("pack", "", "Default required applied environment pack name")
	tagsCSV := fs.String("tags", "", "Default required capability tags (comma-separated)")
	reqOS := fs.String("os", "", "Default required worker OS (linux|darwin)")
	reqGPU := fs.Bool("gpu", false, "Default requirement for GPU or Metal acceleration")
	minMemMB := fs.Int64("min-memory-mb", 0, "Default minimum worker memory in MiB")
	syncMode := fs.String("sync", cfg.DefaultSyncMode, "Default repo sync mode: auto, origin, or bundle")
	includeDirty := fs.Bool("include-dirty", false, "Apply uncommitted local diff on top of worker worktrees")
	model := fs.String("model", "", "Default agy model override on workers")
	effort := fs.String("effort", "", "Default reasoning effort override on workers")
	mode := fs.String("mode", "", "Default agent execution mode (accept-edits, auto, plan)")
	sandbox := fs.Bool("sandbox", false, "Run remote agy in sandbox mode")
	dangerous := fs.Bool("dangerously-skip-permissions", cfg.DefaultDangerously, "Auto-approve tool permissions in remote worktrees")
	setupCmd := fs.String("setup", "", "Default setup command to run in fresh worktrees")
	runEnvSetup := fs.Bool("env-setup", false, "Run .agents/environment.json install command if present")
	timeoutStr := fs.String("timeout", fmt.Sprintf("%ds", cfg.DefaultTimeoutSec), "Default per-job timeout duration (e.g. 30m)")
	noAutoCommit := fs.Bool("no-auto-commit", false, "Do not auto-commit dirty files at end of worker turns")
	retries := fs.Int("retries", 1, "Failover retries on transient worker dispatch errors")
	wait := fs.Bool("wait", true, "Wait for all tasks (with work-stealing queue for overflow)")
	collect := fs.Bool("collect", false, "Collect finished commits serially into local fleet/<batch>/<task> branches")
	cleanup := fs.Bool("cleanup", false, "Delete remote job worktrees after collecting")
	checkConflicts := fs.Bool("check-conflicts", true, "Check pairwise git merge-tree conflicts across collected branches")
	failOnConflict := fs.Bool("fail-on-conflict", false, "Exit non-zero when pairwise merge-tree conflict check detects conflicts")
	force := fs.Bool("force", false, "Allow overwriting existing non-fleet/* local branches on collect")
	asJSON := fs.Bool("json", false, "Output JSON summary")
	if helped, err := parseFlags(fs, args); helped || err != nil {
		return err
	}

	timeoutDur, err := parsePositiveTimeout(*timeoutStr)
	if err != nil {
		return err
	}
	if *retries < 0 {
		return errors.New("--retries must be >= 0")
	}

	var manifest fanoutManifest
	var tasks []types.FanoutTask

	if *filePath != "" {
		var raw []byte
		if *filePath == "-" {
			raw, err = io.ReadAll(os.Stdin)
		} else {
			raw, err = os.ReadFile(*filePath)
		}
		if err != nil {
			return fmt.Errorf("read fanout tasks: %w", err)
		}
		trimmed := strings.TrimSpace(string(raw))
		if strings.HasPrefix(trimmed, "[") {
			if err := json.Unmarshal([]byte(trimmed), &tasks); err != nil {
				return fmt.Errorf("parse fanout task array: %w", err)
			}
		} else {
			if err := json.Unmarshal([]byte(trimmed), &manifest); err != nil {
				return fmt.Errorf("parse fanout manifest: %w", err)
			}
			tasks = append(tasks, manifest.Tasks...)
		}
	}

	for _, rawTask := range inlineTasks {
		id := ""
		prompt := rawTask
		if sep := strings.Index(rawTask, "::"); sep > 0 {
			candID := strings.TrimSpace(rawTask[:sep])
			candPrompt := strings.TrimSpace(rawTask[sep+2:])
			if candID != "" && candPrompt != "" {
				id = candID
				prompt = candPrompt
			}
		}
		tasks = append(tasks, types.FanoutTask{ID: id, Prompt: prompt})
	}

	if len(tasks) == 0 {
		return errors.New("provide tasks via --file <tasks.json|-> or one or more --task \"...\" flags")
	}

	effBatch := *batchID
	if effBatch == "" {
		effBatch = manifest.BatchID
	}
	effRepo := *repoDir
	if effRepo == "." && manifest.RepoPath != "" {
		effRepo = manifest.RepoPath
	}
	effPack := *reqPack
	if effPack == "" {
		effPack = manifest.Pack
	}
	effTags := splitCSV(*tagsCSV)
	if len(effTags) == 0 && len(manifest.Tags) > 0 {
		effTags = manifest.Tags
	}
	effOS := *reqOS
	if effOS == "" {
		effOS = manifest.OS
	}
	effGPU := *reqGPU || manifest.GPU
	effMinMem := *minMemMB
	if effMinMem == 0 {
		effMinMem = manifest.MinMemoryMB
	}
	effSync := *syncMode
	if manifest.SyncMode != "" && effSync == cfg.DefaultSyncMode {
		effSync = manifest.SyncMode
	}
	effModel := *model
	if effModel == "" {
		effModel = manifest.Model
	}
	effEffort := *effort
	if effEffort == "" {
		effEffort = manifest.Effort
	}
	effMode := *mode
	if effMode == "" {
		effMode = manifest.Mode
	}
	effTimeout := int(timeoutDur.Seconds())
	if manifest.TimeoutSeconds > 0 && *timeoutStr == fmt.Sprintf("%ds", cfg.DefaultTimeoutSec) {
		effTimeout = manifest.TimeoutSeconds
	}

	var onProgress func(client.FanoutProgressEvent)
	if !*asJSON {
		onProgress = func(ev client.FanoutProgressEvent) {
			switch ev.Kind {
			case "dispatched":
				fmt.Fprintf(os.Stderr, "[fanout] dispatched %s -> %s (job=%s sync=%s)\n", ev.TaskID, ev.Worker, ev.JobID, ev.SyncMode)
			case "retry":
				fmt.Fprintf(os.Stderr, "[fanout] retry %s (attempt %d on %s): %s\n", ev.TaskID, ev.Attempt, ev.Worker, ev.Error)
			case "done":
				fmt.Fprintf(os.Stderr, "[fanout] done %s on %s (+%d commits, %.1fs)\n", ev.TaskID, ev.Worker, ev.Commits, ev.Duration)
			case "failed":
				if ev.Worker != "" {
					fmt.Fprintf(os.Stderr, "[fanout] failed %s on %s: %s\n", ev.TaskID, ev.Worker, ev.Error)
				} else {
					fmt.Fprintf(os.Stderr, "[fanout] failed %s: %s\n", ev.TaskID, ev.Error)
				}
			case "collected":
				fmt.Fprintf(os.Stderr, "[fanout] collected %s -> %s\n", ev.TaskID, ev.Branch)
			}
		}
	}

	cl := client.New(cfg)
	summary, err := cl.Fanout(ctx, tasks, client.FanoutOptions{
		BatchID:               effBatch,
		DefaultRepoPath:       effRepo,
		DefaultPack:           effPack,
		DefaultTags:           effTags,
		DefaultOS:             effOS,
		DefaultGPU:            effGPU,
		DefaultMinMemoryMB:    effMinMem,
		DefaultSyncMode:       effSync,
		DefaultIncludeDirty:   *includeDirty,
		DefaultModel:          effModel,
		DefaultEffort:         effEffort,
		DefaultMode:           effMode,
		DefaultSandbox:        *sandbox,
		DefaultDangerously:    *dangerous,
		DefaultSetupCommand:   *setupCmd,
		DefaultRunEnvSetup:    *runEnvSetup,
		DefaultAutoCommit:     !*noAutoCommit,
		DefaultTimeoutSeconds: effTimeout,
		MaxRetries:            *retries,
		Wait:                  *wait || *collect,
		Collect:               *collect,
		Cleanup:               *cleanup,
		CheckConflicts:        *checkConflicts,
		ForceBranch:           *force,
		OnProgress:            onProgress,
	})
	if err != nil {
		return err
	}

	if *asJSON {
		if jerr := printJSON(summary); jerr != nil {
			return jerr
		}
	} else {
		printFanoutSummary(summary)
	}

	if summary.Failed > 0 {
		return fmt.Errorf("fanout %s finished with %d/%d failed task(s)", summary.BatchID, summary.Failed, summary.Total)
	}
	if *failOnConflict && len(summary.Conflicts) > 0 {
		return fmt.Errorf("fanout %s detected %d merge-tree conflict pair(s)", summary.BatchID, len(summary.Conflicts))
	}
	return nil
}

func printFanoutSummary(sum *client.FanoutSummary) {
	fmt.Printf("Batch: %s (%d total, %d succeeded, %d failed", sum.BatchID, sum.Total, sum.Succeeded, sum.Failed)
	if sum.Running > 0 {
		fmt.Printf(", %d running", sum.Running)
	}
	fmt.Printf(", %.1fs", sum.DurationSec)
	if sum.TotalTokens > 0 {
		fmt.Printf(", tokens=%d", sum.TotalTokens)
	}
	fmt.Println(")")

	tw := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(tw, "TASK\tWORKER\tSTATUS\tCOMMITS\tDURATION\tBRANCH / ERROR")
	for _, r := range sum.Results {
		worker := r.Worker
		if worker == "" {
			worker = "-"
		}
		dur := "-"
		if r.DurationSec > 0 {
			dur = fmt.Sprintf("%.1fs", r.DurationSec)
		}
		commits := "-"
		if r.Commits > 0 {
			commits = fmt.Sprintf("+%d", r.Commits)
		}
		detail := r.Branch
		if r.Collected != nil && r.Collected.HasCommits {
			detail = fmt.Sprintf("%s (%s)", r.Collected.Branch, shortSHA(r.Collected.HeadSHA))
		} else if r.Error != "" {
			detail = r.Error
		} else if r.JobID != "" && r.Status != types.JobStatusDone {
			detail = r.JobID
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", r.TaskID, worker, r.Status, commits, dur, detail)
	}
	_ = tw.Flush()

	if sum.ConflictsClean != nil {
		if *sum.ConflictsClean {
			fmt.Println("\nMerge-tree conflict check: CLEAN (no predicted conflicts across collected branches).")
		} else {
			fmt.Printf("\nMerge-tree conflict check: %d conflict pair(s) detected:\n", len(sum.Conflicts))
			for _, c := range sum.Conflicts {
				fmt.Printf("  - %s <-> %s: %s\n", c.BranchA, c.BranchB, c.Message)
			}
		}
	}
}
