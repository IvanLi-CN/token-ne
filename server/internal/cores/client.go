package cores

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
)

type Client struct {
	Token string
	HTTP  *http.Client
}

func NewClient(token string) *Client {
	return &Client{Token: token, HTTP: &http.Client{
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (c *Client) request(ctx context.Context, address, method, path, instance string, snapshot Snapshot, dst any) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://"+address+path, bytes.NewReader(snapshot.Body))
	if err != nil {
		return err
	}
	if path != "/healthz" && path != "/readyz" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
		req.Header.Set(ProtocolHeader, "1")
		req.Header.Set(RequestHeader, id.String())
		if instance != "" {
			req.Header.Set(InstanceHeader, instance)
		}
	}
	if method == http.MethodPut {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(RevisionHeader, strconv.FormatInt(snapshot.Revision, 10))
		if snapshot.Signature != "" {
			req.Header.Set(SignatureHeader, snapshot.Signature)
		}
	}
	for attempt := 0; ; attempt++ {
		err = c.send(req, dst)
		if err == nil || method != http.MethodPut || attempt == 3 || !errors.Is(err, errRetry) {
			return err
		}
		timer := time.NewTimer(time.Second << attempt)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
		req = req.Clone(ctx)
		req.Body, err = req.GetBody()
		if err != nil {
			return err
		}
	}
}

const maxResponse = 1 << 20

var errRetry = errors.New("core temporarily unavailable")

func (c *Client) send(req *http.Request, dst any) error {
	r, err := c.HTTP.Do(req)
	if err != nil {
		return errRetry
	}
	defer r.Body.Close()
	if r.StatusCode >= 500 {
		return errRetry
	}
	if r.StatusCode != http.StatusOK {
		var reply struct{ Error struct{ Code string } }
		_ = json.NewDecoder(io.LimitReader(r.Body, 65536)).Decode(&reply)
		if r.StatusCode == 409 {
			switch reply.Error.Code {
			case "override_active":
				return ErrOverride
			case "stale_revision":
				return ErrStaleRevision
			case "incompatible_version":
				return ErrCompatibility
			case "unsupported_feature":
				return ErrFeature
			}
		}
		return fmt.Errorf("core returned HTTP %d", r.StatusCode)
	}
	if dst == nil {
		return nil
	}
	// The live active snapshot is bounded by 200 records and can legitimately
	// exceed the old 64 KiB cap; one megabyte keeps every control response
	// bounded while accepting a full live payload.
	b, err := io.ReadAll(io.LimitReader(r.Body, maxResponse+1))
	if err != nil || len(b) > maxResponse || json.Unmarshal(b, dst) != nil {
		return errors.New("invalid core response")
	}
	return nil
}

func (c *Client) Meta(ctx context.Context, address string) (m Meta, e error) {
	e = c.request(ctx, address, http.MethodGet, "/internal/v1/meta", "", Snapshot{}, &m)
	if e == nil {
		e = m.Compatible()
	}
	return
}
func (c *Client) Live(ctx context.Context, address string) bool {
	return c.request(ctx, address, http.MethodGet, "/healthz", "", Snapshot{}, nil) == nil
}

// Active reads the bounded `/internal/v1/live` snapshot. The control plane
// only asks instances that declared the live_snapshot capability, and the
// response is validated before it can enter the live view.
func (c *Client) Active(ctx context.Context, address, instance string) (LiveActive, error) {
	var a LiveActive
	if err := c.request(ctx, address, http.MethodGet, "/internal/v1/live", instance, Snapshot{}, &a); err != nil {
		return LiveActive{}, err
	}
	if a.InstanceID != instance {
		return LiveActive{}, ErrInvalid
	}
	if err := a.Validate(time.Now()); err != nil {
		return LiveActive{}, err
	}
	return a, nil
}
func (c *Client) Ready(ctx context.Context, address string) bool {
	return c.request(ctx, address, http.MethodGet, "/readyz", "", Snapshot{}, nil) == nil
}
func (c *Client) Status(ctx context.Context, address, instance string) (s Status, e error) {
	e = c.request(ctx, address, http.MethodGet, "/internal/v1/status", instance, Snapshot{}, &s)
	if e == nil && s.Instance != instance {
		e = ErrInvalid
	}
	if e == nil {
		e = s.Validate(time.Now())
	}
	return
}

// AffinityInvalidate pushes the fast-path cache invalidation. The endpoint is
// intentionally separate from config push so a manual repair does not wait for
// the next snapshot revision.
func (c *Client) AffinityInvalidate(ctx context.Context, address, requestID string, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, "http://"+address+"/internal/v1/affinity/invalidate", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set(ProtocolHeader, "1")
	req.Header.Set(RequestHeader, requestID)
	req.Header.Set("Content-Type", "application/json")
	response, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 1<<20))
	if response.StatusCode >= 500 {
		return errRetry
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return ErrInvalid
	}
	return nil
}

func (c *Client) Push(ctx context.Context, address, instance string, s Snapshot) error {
	var ack struct {
		Protocol  int    `json:"protocol_version"`
		Instance  string `json:"instance_id"`
		Revision  int64  `json:"applied_revision"`
		Schema    int    `json:"config_schema_version"`
		Signature string `json:"signature_state"`
	}
	if err := c.request(ctx, address, http.MethodPut, "/internal/v1/config", instance, s, &ack); err != nil {
		return err
	}
	// The core echoes the schema it applied; a mixed fleet applies different ones.
	if ack.Protocol != Protocol || ack.Schema != s.Schema {
		return ErrCompatibility
	}
	if ack.Instance != instance || ack.Revision != s.Revision {
		return ErrInvalid
	}
	switch ack.Signature {
	case "valid", "invalid", "missing", "off":
		return nil
	}
	return ErrInvalid
}
