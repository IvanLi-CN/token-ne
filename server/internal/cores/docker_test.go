package cores

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/google/uuid"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

func TestDockerManagedContainerContract(t *testing.T) {
	var request map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if e := json.NewDecoder(r.Body).Decode(&request); e != nil {
			t.Error(e)
		}
		w.WriteHeader(201)
		_, _ = w.Write([]byte(`{"Id":"new"}`))
	}))
	defer srv.Close()
	engine := &Engine{HTTP: srv.Client(), Base: srv.URL}
	spec := ContainerSpec{Instance: uuid.NewString(), Version: "0.2.0", Name: "core-new", Image: "core@sha256:abc", Project: "project", Networks: []string{"edge", "core-control"}, StateHostDir: "/srv/core", ControlURL: "http://api:8080", Token: "secret"}
	if _, e := engine.Create(context.Background(), spec); e != nil {
		t.Fatal(e)
	}
	host := request["HostConfig"].(map[string]any)
	if host["RestartPolicy"].(map[string]any)["Name"] != "no" || len(host["PortBindings"].(map[string]any)) != 0 {
		t.Fatal(host)
	}
	if request["Healthcheck"] == nil || host["Healthcheck"] != nil {
		t.Fatal("healthcheck in wrong Docker schema location")
	}
	labels := request["Labels"].(map[string]any)
	for _, key := range []string{RoleLabel, VersionLabel, InstanceLabel, "com.docker.compose.project", "com.docker.compose.service", "com.docker.compose.oneoff", "com.docker.compose.config-hash"} {
		if labels[key] == nil {
			t.Fatal("missing label", key)
		}
	}
	hash := labels["com.docker.compose.config-hash"]
	spec.Token = "rotated"
	if _, e := engine.Create(context.Background(), spec); e != nil {
		t.Fatal(e)
	}
	if request["Labels"].(map[string]any)["com.docker.compose.config-hash"] == hash {
		t.Fatal("hash ignored runtime configuration")
	}
	networks := request["NetworkingConfig"].(map[string]any)["EndpointsConfig"].(map[string]any)
	if len(networks) != 2 {
		t.Fatal(networks)
	}
}
func TestDockerCreateAcceptsEgressNetwork(t *testing.T) {
	var request map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if e := json.NewDecoder(r.Body).Decode(&request); e != nil {
			t.Error(e)
		}
		w.WriteHeader(201)
		_, _ = w.Write([]byte(`{"Id":"new"}`))
	}))
	defer srv.Close()
	engine := &Engine{HTTP: srv.Client(), Base: srv.URL}
	spec := ContainerSpec{Instance: uuid.NewString(), Version: "1.7.4", Name: "core-egress", Image: "core@sha256:abc", Project: "project",
		Networks: []string{"token_ne_edge", "token_ne_core_control", "token_ne_egress"}, StateHostDir: "/srv/core", ControlURL: "http://api:8080", Token: "secret"}
	if _, e := engine.Create(context.Background(), spec); e != nil {
		t.Fatal(e)
	}
	host := request["HostConfig"].(map[string]any)
	if host["NetworkMode"] != "token_ne_edge" {
		t.Fatalf("network mode: %v", host["NetworkMode"])
	}
	networks := request["NetworkingConfig"].(map[string]any)["EndpointsConfig"].(map[string]any)
	if len(networks) != 3 || networks["token_ne_egress"] == nil {
		t.Fatal(networks)
	}
}

func TestDockerCreateRejectsInvalidNetworks(t *testing.T) {
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(201)
		_, _ = w.Write([]byte(`{"Id":"new"}`))
	}))
	defer srv.Close()
	engine := &Engine{HTTP: srv.Client(), Base: srv.URL}
	for _, networks := range [][]string{
		nil,
		{"token_ne_edge"},
		{"token_ne_edge", "token_ne_edge"},
		{"token_ne_edge", " "},
	} {
		spec := ContainerSpec{Instance: uuid.NewString(), Version: "1.7.4", Name: "core-bad", Image: "core@sha256:abc", Project: "project",
			Networks: networks, StateHostDir: "/srv/core", ControlURL: "http://api:8080", Token: "secret"}
		if _, e := engine.Create(context.Background(), spec); !errors.Is(e, ErrInvalid) {
			t.Fatalf("networks %v: %v", networks, e)
		}
	}
	if called {
		t.Fatal("invalid spec reached the Docker API")
	}
}

func TestDockerInspectStateAndHealth(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"Id":"a","Name":"/core","State":{"Status":"running","Health":{"Status":"healthy"}},"NetworkSettings":{"Networks":{}}}`))
	}))
	defer srv.Close()
	engine := Engine{HTTP: srv.Client(), Base: srv.URL}
	c, e := engine.Inspect(context.Background(), "a")
	if e != nil || c.State != "running" || c.Health != "healthy" {
		t.Fatalf("inspect: %#v %v", c, e)
	}
}
func TestDockerHostEmptyUsesUnixDefault(t *testing.T) {
	engine, e := NewEngine("")
	if e != nil || engine.HTTP == nil || engine.Base != "http://docker/v1.44" {
		t.Fatalf("default Docker host: %v", e)
	}
	for _, host := range []string{"https://docker:2376", "tcp://", "unix://relative", "invalid"} {
		if _, e := NewEngine(host); e == nil {
			t.Fatal("invalid host accepted", host)
		}
	}
}

func TestEnsureStateDirRunsHelper(t *testing.T) {
	var create map[string]any
	wait := false
	removed := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/containers/create"):
			if e := json.NewDecoder(r.Body).Decode(&create); e != nil {
				t.Error(e)
			}
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{"Id":"helper"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/containers/helper/start":
			w.WriteHeader(204)
		case r.Method == http.MethodPost && r.URL.Path == "/containers/helper/wait":
			wait = true
			_, _ = w.Write([]byte(`{"StatusCode":0}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/containers/helper":
			removed = true
			w.WriteHeader(204)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	engine := Engine{HTTP: srv.Client(), Base: srv.URL, StateInitImage: "busybox:1.37"}
	id := uuid.NewString()
	if e := engine.EnsureStateDir(context.Background(), "/srv/cores", id); e != nil {
		t.Fatal(e)
	}
	if !wait || !removed {
		t.Fatalf("helper lifecycle incomplete: wait=%t removed=%t", wait, removed)
	}
	host := create["HostConfig"].(map[string]any)
	binds := host["Binds"].([]any)
	if len(binds) != 1 || binds[0] != "/srv/cores:/state" || host["NetworkMode"] != "none" {
		t.Fatalf("unsafe helper mount: %#v", host)
	}
	cmd := create["Cmd"].([]any)
	if !strings.Contains(cmd[2].(string), id) || !strings.Contains(cmd[2].(string), "chown 10001:10001") {
		t.Fatalf("helper command: %#v", cmd)
	}
}

func TestEnsureStateDirRejectsUnsafeInvocation(t *testing.T) {
	engine := &Engine{HTTP: http.DefaultClient, Base: "http://127.0.0.1:1", StateInitImage: "busybox:1.37"}
	for _, tc := range []struct{ hostDir, instance string }{
		{"relative/state", uuid.NewString()},
		{"/srv/cores", "not-a-uuid"},
		{"/srv/cores", ""},
		{"", uuid.NewString()},
	} {
		if e := engine.EnsureStateDir(context.Background(), tc.hostDir, tc.instance); !errors.Is(e, ErrInvalid) {
			t.Fatalf("guard %q %q: %v", tc.hostDir, tc.instance, e)
		}
	}
	engine.StateInitImage = ""
	if e := engine.EnsureStateDir(context.Background(), "/srv/cores", uuid.NewString()); !errors.Is(e, ErrInvalid) {
		t.Fatalf("missing helper image: %v", e)
	}
}

func TestEnsureStateDirPropagatesHelperFailure(t *testing.T) {
	createFailure := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer createFailure.Close()
	engine := &Engine{HTTP: createFailure.Client(), Base: createFailure.URL, StateInitImage: "busybox:1.37"}
	if e := engine.EnsureStateDir(context.Background(), "/srv/cores", uuid.NewString()); e == nil {
		t.Fatal("container create failure ignored")
	}

	helperFailure := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/containers/create"):
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{"Id":"helper"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/containers/helper/start":
			w.WriteHeader(204)
		case r.Method == http.MethodPost && r.URL.Path == "/containers/helper/wait":
			_, _ = w.Write([]byte(`{"StatusCode":1}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/containers/helper":
			w.WriteHeader(204)
		default:
			http.NotFound(w, r)
		}
	}))
	defer helperFailure.Close()
	engine = &Engine{HTTP: helperFailure.Client(), Base: helperFailure.URL, StateInitImage: "busybox:1.37"}
	e := engine.EnsureStateDir(context.Background(), "/srv/cores", uuid.NewString())
	if e == nil || !strings.Contains(e.Error(), "exited with status 1") {
		t.Fatalf("helper exit status ignored: %v", e)
	}
}

func TestRemoveStateDirRunsHelperAndRejectsNonUUID(t *testing.T) {
	var create map[string]any
	removed := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/containers/create"):
			if e := json.NewDecoder(r.Body).Decode(&create); e != nil {
				t.Error(e)
			}
			w.WriteHeader(201)
			_, _ = w.Write([]byte(`{"Id":"helper"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/containers/helper/start":
			w.WriteHeader(204)
		case r.Method == http.MethodPost && r.URL.Path == "/containers/helper/wait":
			_, _ = w.Write([]byte(`{"StatusCode":0}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/containers/helper":
			removed = true
			w.WriteHeader(204)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	engine := &Engine{HTTP: srv.Client(), Base: srv.URL, StateInitImage: "busybox:1.37"}
	id := uuid.NewString()
	if e := engine.RemoveStateDir(context.Background(), "/srv/cores", id); e != nil {
		t.Fatal(e)
	}
	if !removed {
		t.Fatal("removal helper container was not cleaned up")
	}
	host := create["HostConfig"].(map[string]any)
	binds := host["Binds"].([]any)
	if len(binds) != 1 || binds[0] != "/srv/cores:/state" || host["NetworkMode"] != "none" {
		t.Fatalf("unsafe removal mount: %#v", host)
	}
	cmd := create["Cmd"].([]any)
	if got := cmd[2].(string); got != "rm -rf /state/"+id {
		t.Fatalf("removal command: %q", got)
	}

	unreachable := &Engine{HTTP: http.DefaultClient, Base: "http://127.0.0.1:1", StateInitImage: "busybox:1.37"}
	for _, tc := range []struct{ hostDir, instance string }{
		{"relative/state", id},
		{"/srv/cores", "not-a-uuid"},
		{"/srv/cores", ""},
		{"/srv/cores", "../../etc"},
		{"", id},
	} {
		if e := unreachable.RemoveStateDir(context.Background(), tc.hostDir, tc.instance); !errors.Is(e, ErrInvalid) {
			t.Fatalf("guard %q %q: %v", tc.hostDir, tc.instance, e)
		}
		if _, e := unreachable.StateDirExists(context.Background(), tc.hostDir, tc.instance); !errors.Is(e, ErrInvalid) {
			t.Fatalf("directory probe guard %q %q: %v", tc.hostDir, tc.instance, e)
		}
	}
	unreachable.StateInitImage = ""
	if e := unreachable.RemoveStateDir(context.Background(), "/srv/cores", id); !errors.Is(e, ErrInvalid) {
		t.Fatalf("missing helper image: %v", e)
	}
}

func TestStateDirExistsReportsHelperStatus(t *testing.T) {
	for _, tc := range []struct {
		status int
		want   bool
	}{{0, true}, {1, false}} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/containers/create"):
				w.WriteHeader(201)
				_, _ = w.Write([]byte(`{"Id":"helper"}`))
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/start"):
				w.WriteHeader(204)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/wait"):
				_, _ = w.Write([]byte(`{"StatusCode":` + strconv.Itoa(tc.status) + `}`))
			case r.Method == http.MethodDelete:
				w.WriteHeader(204)
			default:
				http.NotFound(w, r)
			}
		}))
		engine := &Engine{HTTP: srv.Client(), Base: srv.URL, StateInitImage: "busybox:1.37"}
		exists, e := engine.StateDirExists(context.Background(), "/srv/cores", uuid.NewString())
		srv.Close()
		if e != nil || exists != tc.want {
			t.Fatalf("status %d: exists=%t err=%v", tc.status, exists, e)
		}
	}
}
