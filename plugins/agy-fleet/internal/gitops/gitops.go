package gitops

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"agy-fleet/internal/types"
)

var (
	ErrBaseSHAMissing = errors.New("base commit SHA not found in repository")
	ErrInvalidBundle  = errors.New("invalid or corrupt git bundle")
	ErrBranchExists   = errors.New("target local branch already exists (pass --force to overwrite)")
)

// LocalRepoInfo describes a local git repository on the coordinator.
type LocalRepoInfo struct {
	RootDir      string
	HeadSHA      string
	Branch       string
	RemoteURL    string
	RepoKey      string
	IsDirty      bool
	HeadOnOrigin bool
}

// FinalizeResult summarizes the git state of a worker worktree after a job turn.
type FinalizeResult struct {
	HeadSHA       string
	CommitsAhead  int
	DiffStat      string
	DirtyFiles    []string
	AutoCommitted bool
}

// CollectSummary describes commits imported into the coordinator's local repo.
type CollectSummary struct {
	Branch     string `json:"branch"`
	HeadSHA    string `json:"head_sha"`
	CommitLog  string `json:"commit_log"`
	DiffStat   string `json:"diff_stat"`
	HasCommits bool   `json:"has_commits"`
}

// MergeConflictPair describes a predicted merge conflict between two local branches.
type MergeConflictPair struct {
	BranchA string   `json:"branch_a"`
	BranchB string   `json:"branch_b"`
	Files   []string `json:"files,omitempty"`
	Message string   `json:"message,omitempty"`
}

// CheckMergeTreeConflict checks whether merging branchA and branchB in localDir would conflict
// using `git merge-tree --write-tree --name-only` without touching the working tree or index.
// Returns (nil, nil) when the two branches merge cleanly.
func CheckMergeTreeConflict(ctx context.Context, localDir, branchA, branchB string) (*MergeConflictPair, error) {
	if err := types.ValidateGitRef(branchA); err != nil {
		return nil, err
	}
	if err := types.ValidateGitRef(branchB); err != nil {
		return nil, err
	}
	stdout, stderr, err := runGit(ctx, nil, "-C", localDir, "merge-tree", "--write-tree", "--name-only", "refs/heads/"+branchA, "refs/heads/"+branchB)
	if err == nil {
		return nil, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
		files := parseMergeTreeConflictFiles(stdout)
		msg := strings.TrimSpace(stderr)
		if msg == "" {
			if len(files) > 0 {
				msg = fmt.Sprintf("merge conflict in %d file(s): %s", len(files), strings.Join(files, ", "))
			} else {
				msg = "merge conflict detected between branches"
			}
		}
		return &MergeConflictPair{
			BranchA: branchA,
			BranchB: branchB,
			Files:   files,
			Message: msg,
		}, nil
	}
	return nil, fmt.Errorf("git merge-tree %s %s failed: %s (%w)", branchA, branchB, strings.TrimSpace(stderr), err)
}

func parseMergeTreeConflictFiles(stdout string) []string {
	lines := strings.Split(strings.ReplaceAll(stdout, "\r\n", "\n"), "\n")
	if len(lines) <= 1 {
		return nil
	}
	// Output format for `git merge-tree --write-tree --name-only`:
	// Line 0: <tree-oid>
	// Lines 1..k: conflicted file paths (terminated by an empty line before informational messages)
	var files []string
	seen := make(map[string]bool)
	for _, raw := range lines[1:] {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			break
		}
		if strings.HasPrefix(trimmed, "CONFLICT ") || strings.HasPrefix(trimmed, "Auto-merging ") {
			continue
		}
		if !seen[trimmed] {
			seen[trimmed] = true
			files = append(files, trimmed)
		}
	}
	sort.Strings(files)
	return files
}

func runGit(ctx context.Context, stdin []byte, args ...string) (string, string, error) {
	fullArgs := append([]string{"-c", "gc.auto=0", "-c", "maintenance.auto=false"}, args...)
	cmd := exec.CommandContext(ctx, "git", fullArgs...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func BareRepoPath(dataDir, repoKey string) (string, error) {
	if err := types.ValidateRepoKey(repoKey); err != nil {
		return "", err
	}
	reposRoot := filepath.Join(dataDir, "repos")
	return types.SafeSubpath(reposRoot, filepath.FromSlash(repoKey)+".git")
}

func WorktreePath(dataDir, jobID string) (string, error) {
	if err := types.ValidateJobID(jobID); err != nil {
		return "", err
	}
	wtRoot := filepath.Join(dataDir, "worktrees")
	return types.SafeSubpath(wtRoot, jobID)
}

// InspectLocalRepo gathers metadata about the coordinator's local git repository.
func InspectLocalRepo(ctx context.Context, dir string) (*LocalRepoInfo, error) {
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	rootOut, stderr, err := runGit(ctx, nil, "-C", absDir, "rev-parse", "--show-toplevel")
	if err != nil {
		return nil, fmt.Errorf("not a git repository (%s): %s", absDir, strings.TrimSpace(stderr))
	}
	rootDir := strings.TrimSpace(rootOut)

	headOut, stderr, err := runGit(ctx, nil, "-C", rootDir, "rev-parse", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("resolve HEAD in %s: %s", rootDir, strings.TrimSpace(stderr))
	}
	headSHA := strings.TrimSpace(headOut)

	branchOut, _, _ := runGit(ctx, nil, "-C", rootDir, "symbolic-ref", "--short", "HEAD")
	remoteOut, _, _ := runGit(ctx, nil, "-C", rootDir, "remote", "get-url", "origin")
	statusOut, _, _ := runGit(ctx, nil, "-C", rootDir, "status", "--porcelain")

	headOnOrigin := false
	if strings.TrimSpace(remoteOut) != "" {
		rbOut, _, rbErr := runGit(ctx, nil, "-C", rootDir, "branch", "-r", "--contains", headSHA)
		if rbErr == nil {
			for _, line := range strings.Split(rbOut, "\n") {
				trimmed := strings.TrimSpace(line)
				if strings.HasPrefix(trimmed, "origin/") {
					headOnOrigin = true
					break
				}
			}
		}
	}

	remoteURL := strings.TrimSpace(remoteOut)
	return &LocalRepoInfo{
		RootDir:      rootDir,
		HeadSHA:      headSHA,
		Branch:       strings.TrimSpace(branchOut),
		RemoteURL:    remoteURL,
		RepoKey:      types.NormalizeRepoKey(remoteURL, rootDir),
		IsDirty:      strings.TrimSpace(statusOut) != "",
		HeadOnOrigin: headOnOrigin,
	}, nil
}

// ListBareRefs lists refs and deduplicated commit SHAs present in a bare repository.
func ListBareRefs(ctx context.Context, bareDir string) (*types.RepoRefsResponse, error) {
	resp := &types.RepoRefsResponse{
		Refs: map[string]string{},
	}
	if _, err := os.Stat(bareDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			resp.Exists = false
			return resp, nil
		}
		return nil, err
	}
	resp.Exists = true
	out, stderr, err := runGit(ctx, nil, "--git-dir", bareDir, "for-each-ref", "--format=%(objectname) %(refname)")
	if err != nil {
		return nil, fmt.Errorf("list refs in %s: %s", bareDir, strings.TrimSpace(stderr))
	}
	seen := make(map[string]struct{})
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, " ", 2)
		if len(parts) != 2 {
			continue
		}
		sha, ref := parts[0], parts[1]
		resp.Refs[ref] = sha
		if _, ok := seen[sha]; !ok {
			seen[sha] = struct{}{}
			resp.SHAs = append(resp.SHAs, sha)
		}
	}
	sort.Strings(resp.SHAs)
	return resp, nil
}

// SyncOrigin initializes/fetches a bare mirror from origin into refs/remotes/origin/*
// so active job branches under refs/heads/fleet/* are never pruned or overwritten.
func SyncOrigin(ctx context.Context, bareDir, remoteURL, baseSHA string) error {
	if err := types.ValidateRemoteURL(remoteURL); err != nil {
		return err
	}
	if err := types.ValidateGitSHA(baseSHA); err != nil {
		return err
	}
	if _, err := os.Stat(bareDir); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(bareDir, 0o700); err != nil {
			return err
		}
		if _, stderr, err := runGit(ctx, nil, "init", "--bare", bareDir); err != nil {
			return fmt.Errorf("git init --bare failed: %s", strings.TrimSpace(stderr))
		}
		if _, stderr, err := runGit(ctx, nil, "--git-dir", bareDir, "remote", "add", "origin", remoteURL); err != nil {
			return fmt.Errorf("git remote add origin failed: %s", strings.TrimSpace(stderr))
		}
	} else if err != nil {
		return err
	} else {
		if _, _, err := runGit(ctx, nil, "--git-dir", bareDir, "remote", "set-url", "origin", remoteURL); err != nil {
			_, _, _ = runGit(ctx, nil, "--git-dir", bareDir, "remote", "add", "origin", remoteURL)
		}
	}

	_, stderr, err := runGit(ctx, nil, "--git-dir", bareDir, "fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*")
	if err != nil {
		return fmt.Errorf("git fetch origin failed: %s", strings.TrimSpace(stderr))
	}

	if _, _, err := runGit(ctx, nil, "--git-dir", bareDir, "cat-file", "-e", baseSHA+"^{commit}"); err != nil {
		return ErrBaseSHAMissing
	}
	// Anchor baseSHA so GC cannot prune it before worktree creation.
	_, _, _ = runGit(ctx, nil, "--git-dir", bareDir, "update-ref", "refs/agy-fleet/bases/"+baseSHA, baseSHA)
	return nil
}

// UnbundleIntoBare initializes (if needed) and imports a git bundle into bareDir
// under refs/agy-fleet/bundle-imports/* so refs/heads/fleet/* is never overwritten.
func UnbundleIntoBare(ctx context.Context, bareDir, bundlePath, baseSHA string) error {
	if err := types.ValidateGitSHA(baseSHA); err != nil {
		return err
	}
	if _, _, err := runGit(ctx, nil, "bundle", "list-heads", bundlePath); err != nil {
		return ErrInvalidBundle
	}
	if _, err := os.Stat(bareDir); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(bareDir, 0o700); err != nil {
			return err
		}
		if _, stderr, err := runGit(ctx, nil, "init", "--bare", bareDir); err != nil {
			return fmt.Errorf("git init --bare failed: %s", strings.TrimSpace(stderr))
		}
	} else if err != nil {
		return err
	}

	_, stderr, err := runGit(ctx, nil, "--git-dir", bareDir, "fetch", "--force", bundlePath, "+refs/*:refs/agy-fleet/bundle-imports/*")
	if err != nil {
		if strings.Contains(strings.ToLower(stderr), "bundle") || strings.Contains(strings.ToLower(stderr), "not a git") {
			return ErrInvalidBundle
		}
		return fmt.Errorf("git fetch bundle failed: %s", strings.TrimSpace(stderr))
	}
	if _, _, err := runGit(ctx, nil, "--git-dir", bareDir, "cat-file", "-e", baseSHA+"^{commit}"); err != nil {
		return fmt.Errorf("%w: %s not present after unbundling", ErrBaseSHAMissing, baseSHA)
	}
	_, _, _ = runGit(ctx, nil, "--git-dir", bareDir, "update-ref", "refs/agy-fleet/bases/"+baseSHA, baseSHA)
	return nil
}

// HasCommit checks if bareDir already contains baseSHA.
func HasCommit(ctx context.Context, bareDir, baseSHA string) bool {
	if types.ValidateGitSHA(baseSHA) != nil {
		return false
	}
	if _, err := os.Stat(bareDir); err != nil {
		return false
	}
	_, _, err := runGit(ctx, nil, "--git-dir", bareDir, "cat-file", "-e", baseSHA+"^{commit}")
	return err == nil
}

// CreateLocalBundle builds a full or incremental delta git bundle for baseSHA.
// Returns (bundlePath, skipped, err). When skipped is true, the worker already has baseSHA.
func CreateLocalBundle(ctx context.Context, localDir, baseSHA string, workerHaveSHAs []string) (string, bool, error) {
	if err := types.ValidateGitSHA(baseSHA); err != nil {
		return "", false, err
	}
	for _, sha := range workerHaveSHAs {
		if sha == baseSHA {
			return "", true, nil
		}
	}

	// Filter worker SHAs to commits present locally; also detect if baseSHA is already an ancestor.
	var common []string
	for _, sha := range workerHaveSHAs {
		if types.ValidateGitSHA(sha) != nil {
			continue
		}
		if _, _, err := runGit(ctx, nil, "-C", localDir, "cat-file", "-e", sha+"^{commit}"); err == nil {
			if _, _, ancErr := runGit(ctx, nil, "-C", localDir, "merge-base", "--is-ancestor", baseSHA, sha); ancErr == nil {
				return "", true, nil
			}
			common = append(common, sha)
			if len(common) >= 64 {
				break
			}
		}
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tempRef := "refs/agy-fleet/sync-" + hex.EncodeToString(rnd[:])
	if _, stderr, err := runGit(ctx, nil, "-C", localDir, "update-ref", tempRef, baseSHA); err != nil {
		return "", false, fmt.Errorf("create temp ref for bundle: %s", strings.TrimSpace(stderr))
	}
	defer func() {
		_, _, _ = runGit(context.Background(), nil, "-C", localDir, "update-ref", "-d", tempRef)
	}()

	tmpFile, err := os.CreateTemp("", "agy-fleet-sync-*.bundle")
	if err != nil {
		return "", false, err
	}
	bundlePath := tmpFile.Name()
	_ = tmpFile.Close()

	args := []string{"-C", localDir, "bundle", "create", bundlePath, tempRef}
	if len(common) > 0 {
		args = append(args, "--not")
		args = append(args, common...)
	}
	_, stderr, err := runGit(ctx, nil, args...)
	if err != nil {
		_ = os.Remove(bundlePath)
		if strings.Contains(stderr, "empty bundle") {
			return "", true, nil
		}
		return "", false, fmt.Errorf("git bundle create failed: %s", strings.TrimSpace(stderr))
	}
	return bundlePath, false, nil
}

// CreateDirtyPatch exports uncommitted tracked changes from localDir relative to HEAD.
func CreateDirtyPatch(ctx context.Context, localDir string) (string, error) {
	out, stderr, err := runGit(ctx, nil, "-C", localDir, "diff", "--binary", "HEAD")
	if err != nil {
		return "", fmt.Errorf("git diff HEAD failed: %s", strings.TrimSpace(stderr))
	}
	return out, nil
}

// CreateWorktree creates an isolated worktree on branchName at baseSHA and applies an optional patch.
func CreateWorktree(ctx context.Context, bareDir, worktreeDir, branchName, baseSHA, dirtyPatch string) error {
	if err := types.ValidateGitRef(branchName); err != nil {
		return err
	}
	if err := types.ValidateGitSHA(baseSHA); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(worktreeDir), 0o700); err != nil {
		return err
	}
	_, _, _ = runGit(ctx, nil, "--git-dir", bareDir, "worktree", "prune")
	_, stderr, err := runGit(ctx, nil, "--git-dir", bareDir, "worktree", "add", "--force", "-B", branchName, worktreeDir, baseSHA)
	if err != nil {
		return fmt.Errorf("git worktree add failed: %s", strings.TrimSpace(stderr))
	}
	if dirtyPatch != "" {
		_, applyErrStr, applyErr := runGit(ctx, []byte(dirtyPatch), "-C", worktreeDir, "apply", "--whitespace=nowarn", "-")
		if applyErr != nil {
			return fmt.Errorf("git apply dirty patch failed: %s", strings.TrimSpace(applyErrStr))
		}
		// Commit the user's local dirty snapshot separately so agent edits stay cleanly separated in git history.
		if _, addErr, err := runGit(ctx, nil, "-C", worktreeDir, "add", "-A"); err != nil {
			return fmt.Errorf("stage dirty patch failed: %s", strings.TrimSpace(addErr))
		}
		if _, commitErr, err := runGit(ctx, nil, "-C", worktreeDir, "-c", "user.name=agy-fleet", "-c", "user.email=agy-fleet@local", "commit", "-m", "[agy-fleet] local uncommitted snapshot"); err != nil {
			return fmt.Errorf("commit dirty patch snapshot failed: %s", strings.TrimSpace(commitErr))
		}
	}
	return nil
}

// FinalizeWorktree inspects git state after a worker run and optionally auto-commits dirty files.
func FinalizeWorktree(ctx context.Context, worktreeDir, jobID, baseSHA string, autoCommit bool) (*FinalizeResult, error) {
	res := &FinalizeResult{}
	statusOut, stderr, err := runGit(ctx, nil, "-C", worktreeDir, "status", "--porcelain")
	if err != nil {
		return nil, fmt.Errorf("git status failed: %s", strings.TrimSpace(stderr))
	}
	for _, line := range strings.Split(statusOut, "\n") {
		if strings.TrimSpace(line) != "" {
			res.DirtyFiles = append(res.DirtyFiles, strings.TrimSpace(line))
		}
	}

	if len(res.DirtyFiles) > 0 && autoCommit {
		if _, addErr, err := runGit(ctx, nil, "-C", worktreeDir, "add", "-A"); err != nil {
			return nil, fmt.Errorf("git add -A failed: %s", strings.TrimSpace(addErr))
		}
		msg := fmt.Sprintf("[agy-fleet] worker changes for %s", jobID)
		if _, commitErr, err := runGit(ctx, nil, "-C", worktreeDir, "-c", "user.name=agy-fleet", "-c", "user.email=agy-fleet@local", "commit", "-m", msg); err == nil {
			res.AutoCommitted = true
			res.DirtyFiles = nil
		} else {
			return nil, fmt.Errorf("auto-commit failed: %s", strings.TrimSpace(commitErr))
		}
	}

	headOut, stderr, err := runGit(ctx, nil, "-C", worktreeDir, "rev-parse", "HEAD")
	if err != nil {
		return nil, fmt.Errorf("git rev-parse HEAD failed: %s", strings.TrimSpace(stderr))
	}
	res.HeadSHA = strings.TrimSpace(headOut)

	if baseSHA != "" && res.HeadSHA != baseSHA {
		countOut, _, countErr := runGit(ctx, nil, "-C", worktreeDir, "rev-list", "--count", baseSHA+"..HEAD")
		if countErr == nil {
			res.CommitsAhead, _ = strconv.Atoi(strings.TrimSpace(countOut))
		}
		diffOut, _, _ := runGit(ctx, nil, "-C", worktreeDir, "diff", "--stat", baseSHA+"..HEAD")
		res.DiffStat = strings.TrimSpace(diffOut)
	}
	return res, nil
}

// CreateResultBundle produces a delta bundle containing all commits between baseSHA and branchName.
func CreateResultBundle(ctx context.Context, bareDir, branchName, baseSHA string) (string, bool, error) {
	if err := types.ValidateGitRef(branchName); err != nil {
		return "", false, err
	}
	if err := types.ValidateGitSHA(baseSHA); err != nil {
		return "", false, err
	}
	ref := "refs/heads/" + branchName
	headOut, stderr, err := runGit(ctx, nil, "--git-dir", bareDir, "rev-parse", ref)
	if err != nil {
		return "", false, fmt.Errorf("resolve %s: %s", ref, strings.TrimSpace(stderr))
	}
	headSHA := strings.TrimSpace(headOut)
	if headSHA == baseSHA {
		return "", false, nil
	}

	tmpFile, err := os.CreateTemp("", "agy-fleet-result-*.bundle")
	if err != nil {
		return "", false, err
	}
	bundlePath := tmpFile.Name()
	_ = tmpFile.Close()

	// Prefer delta bundle baseSHA..ref; if rewritten history, include full branch.
	_, stderr, err = runGit(ctx, nil, "--git-dir", bareDir, "bundle", "create", bundlePath, baseSHA+".."+ref)
	if err != nil {
		_, stderr2, err2 := runGit(ctx, nil, "--git-dir", bareDir, "bundle", "create", bundlePath, ref)
		if err2 != nil {
			_ = os.Remove(bundlePath)
			return "", false, fmt.Errorf("create result bundle failed: %s / %s", strings.TrimSpace(stderr), strings.TrimSpace(stderr2))
		}
	}
	return bundlePath, true, nil
}

// ImportResultBundle fetches a result bundle into localDir under refs/heads/<targetBranch>.
// Non-fleet/* existing branches are protected unless force is true.
func ImportResultBundle(ctx context.Context, localDir, bundlePath, targetBranch, baseSHA string, force bool) (*CollectSummary, error) {
	if err := types.ValidateGitRef(targetBranch); err != nil {
		return nil, err
	}
	dstRef := "refs/heads/" + targetBranch
	if !force && !strings.HasPrefix(targetBranch, "fleet/") {
		if _, _, err := runGit(ctx, nil, "-C", localDir, "rev-parse", "--verify", "--quiet", dstRef); err == nil {
			return nil, fmt.Errorf("%w: %s", ErrBranchExists, targetBranch)
		}
	}
	headsOut, stderr, err := runGit(ctx, nil, "bundle", "list-heads", bundlePath)
	if err != nil {
		return nil, fmt.Errorf("git bundle list-heads failed: %s", strings.TrimSpace(stderr))
	}
	var srcRef, headSHA string
	for _, line := range strings.Split(strings.TrimSpace(headsOut), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 {
			headSHA = fields[0]
			srcRef = fields[1]
			break
		}
	}
	if srcRef == "" {
		return &CollectSummary{Branch: targetBranch, HasCommits: false}, nil
	}

	_, stderr, err = runGit(ctx, nil, "-C", localDir, "fetch", "--force", bundlePath, srcRef+":"+dstRef)
	if err != nil {
		return nil, fmt.Errorf("git fetch result bundle failed: %s", strings.TrimSpace(stderr))
	}

	summary := &CollectSummary{
		Branch:     targetBranch,
		HeadSHA:    headSHA,
		HasCommits: true,
	}
	if baseSHA != "" && types.ValidateGitSHA(baseSHA) == nil {
		logOut, _, _ := runGit(ctx, nil, "-C", localDir, "log", "--oneline", baseSHA+".."+dstRef)
		diffOut, _, _ := runGit(ctx, nil, "-C", localDir, "diff", "--stat", baseSHA+".."+dstRef)
		summary.CommitLog = strings.TrimSpace(logOut)
		summary.DiffStat = strings.TrimSpace(diffOut)
	}
	return summary, nil
}

// PushBranch pushes branchName from worktreeDir to remoteURL (or origin).
func PushBranch(ctx context.Context, worktreeDir, remoteURL, branchName string) error {
	if err := types.ValidateGitRef(branchName); err != nil {
		return err
	}
	target := "origin"
	if remoteURL != "" {
		if err := types.ValidateRemoteURL(remoteURL); err != nil {
			return err
		}
		target = remoteURL
	}
	_, stderr, err := runGit(ctx, nil, "-C", worktreeDir, "push", "--set-upstream", target, "refs/heads/"+branchName)
	if err != nil {
		return fmt.Errorf("git push failed: %s", strings.TrimSpace(stderr))
	}
	return nil
}

// RemoveWorktree deletes the worktree checkout and associated branch in bareDir.
func RemoveWorktree(ctx context.Context, bareDir, worktreeDir, branchName string) error {
	if bareDir != "" && worktreeDir != "" {
		_, _, _ = runGit(ctx, nil, "--git-dir", bareDir, "worktree", "remove", "--force", worktreeDir)
	}
	if worktreeDir != "" {
		_ = os.RemoveAll(worktreeDir)
	}
	if bareDir != "" {
		_, _, _ = runGit(ctx, nil, "--git-dir", bareDir, "worktree", "prune")
		if branchName != "" && types.ValidateGitRef(branchName) == nil {
			_, _, _ = runGit(ctx, nil, "--git-dir", bareDir, "branch", "-D", branchName)
		}
	}
	return nil
}

// ListCachedRepos returns all bare repo keys under <dataDir>/repos.
func ListCachedRepos(dataDir string) []string {
	root := filepath.Join(dataDir, "repos")
	var out []string
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() && strings.HasSuffix(d.Name(), ".git") {
			rel, relErr := filepath.Rel(root, p)
			if relErr == nil {
				out = append(out, strings.TrimSuffix(filepath.ToSlash(rel), ".git"))
			}
			return filepath.SkipDir
		}
		return nil
	})
	sort.Strings(out)
	return out
}
