package types

import (
	"path/filepath"
	"testing"
)

func TestValidateRepoKey(t *testing.T) {
	valid := []string{"my-repo", "owner/repo", "org.1/app_2-v3", "local/my-app"}
	for _, k := range valid {
		if err := ValidateRepoKey(k); err != nil {
			t.Errorf("expected valid repo key %q, got err: %v", k, err)
		}
	}
	invalid := []string{"", "..", "../etc", "a/../b", "/abs/path", "a/b/c", "-flag", "foo bar", "a/."}
	for _, k := range invalid {
		if err := ValidateRepoKey(k); err == nil {
			t.Errorf("expected invalid repo key %q to fail", k)
		}
	}
}

func TestValidateJobID(t *testing.T) {
	if err := ValidateJobID("job-20261217-123456-abc123"); err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	for _, bad := range []string{"", "../x", "a/b", "-bad", "foo..bar", "space id"} {
		if err := ValidateJobID(bad); err == nil {
			t.Errorf("expected job id %q to fail", bad)
		}
	}
}

func TestValidateRemoteURLAndRef(t *testing.T) {
	for _, good := range []string{"https://github.com/org/repo.git", "git@github.com:org/repo.git", "ssh://git@host/repo"} {
		if err := ValidateRemoteURL(good); err != nil {
			t.Errorf("expected valid url %q: %v", good, err)
		}
	}
	for _, bad := range []string{"", "--upload-pack=evil", "file:///etc/passwd", "ext::sh -c evil"} {
		if err := ValidateRemoteURL(bad); err == nil {
			t.Errorf("expected bad url %q to fail", bad)
		}
	}
	for _, badRef := range []string{"", "-flag", "a..b", "foo/", "foo.lock"} {
		if err := ValidateGitRef(badRef); err == nil {
			t.Errorf("expected bad ref %q to fail", badRef)
		}
	}
}

func TestSafeSubpath(t *testing.T) {
	base := t.TempDir()
	got, err := SafeSubpath(base, filepath.Join("owner", "repo.git"))
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if !filepath.IsAbs(got) {
		t.Fatalf("expected abs path, got %q", got)
	}
	if _, err := SafeSubpath(base, "../../etc/passwd"); err == nil {
		t.Fatal("expected traversal to fail")
	}
}

func TestNormalizeRepoKey(t *testing.T) {
	cases := []struct {
		remote string
		dir    string
		want   string
	}{
		{"https://github.com/davenportjw/agent-skills.git", "/tmp/x", "davenportjw/agent-skills"},
		{"git@github.com:davenportjw/agent-skills.git", "/tmp/x", "davenportjw/agent-skills"},
		{"", "/Users/me/code/my_app", "local/my_app"},
	}
	for _, tc := range cases {
		if got := NormalizeRepoKey(tc.remote, tc.dir); got != tc.want {
			t.Errorf("NormalizeRepoKey(%q, %q) = %q, want %q", tc.remote, tc.dir, got, tc.want)
		}
	}
}
