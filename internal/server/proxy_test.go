package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/anilgoudgunda/freegpu/internal/config"
)

func newTestServer(t *testing.T, cfg *config.AppConfig) http.Handler {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	if cfg == nil {
		cfg = &config.AppConfig{
			Port:              11435,
			ActiveModelPreset: "qwen3.6-35b-a3b",
			ContextSize:       131072,
		}
	}
	srv := &Server{
		cfg:          cfg,
		sessionToken: "test-token",
	}
	return srv.Handler()
}

func TestHealthEndpoint(t *testing.T) {
	t.Run("standby when no worker active", func(t *testing.T) {
		h := newTestServer(t, nil)

		req := httptest.NewRequest(http.MethodGet, "/health", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}

		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid json: %v", err)
		}
		if ok, _ := body["ok"].(bool); !ok {
			t.Fatalf("expected ok=true, got %v", body["ok"])
		}
		if app, _ := body["app"].(string); app != "freegpu" {
			t.Fatalf("expected app=freegpu, got %v", body["app"])
		}
		if status, _ := body["status"].(string); status != "standby" {
			t.Fatalf("expected status=standby, got %v", body["status"])
		}
		if healthy, _ := body["llama_healthy"].(bool); healthy {
			t.Fatalf("expected llama_healthy=false, got %v", body["llama_healthy"])
		}
		if port, _ := body["port"].(float64); int(port) != 11435 {
			t.Fatalf("expected port=11435, got %v", body["port"])
		}
		if model, _ := body["active_model"].(string); model != "qwen3.6-35b-a3b" {
			t.Fatalf("expected active_model=qwen3.6-35b-a3b, got %v", body["active_model"])
		}
	})

	t.Run("reports fresh active worker status", func(t *testing.T) {
		cfg := &config.AppConfig{
			Port:              11435,
			ActiveModelPreset: "qwen3.6-35b-a3b",
			ContextSize:       131072,
			ActiveWorker: &config.WorkerTelemetry{
				Status:       "ready",
				LlamaHealthy: true,
				LastSeen:     time.Now(),
			},
		}
		h := newTestServer(t, cfg)

		req := httptest.NewRequest(http.MethodGet, "/health", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d", rec.Code)
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid json: %v", err)
		}
		if status, _ := body["status"].(string); status != "ready" {
			t.Fatalf("expected status=ready, got %v", body["status"])
		}
		if healthy, _ := body["llama_healthy"].(bool); !healthy {
			t.Fatalf("expected llama_healthy=true, got %v", body["llama_healthy"])
		}
	})
}

func TestOpenAIModelsEndpoint(t *testing.T) {
	h := newTestServer(t, nil)

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:11435/v1/models", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		Object string `json:"object"`
		Data   []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if resp.Object != "list" {
		t.Fatalf("expected object=list, got %q", resp.Object)
	}

	got := make(map[string]bool, len(resp.Data))
	for _, m := range resp.Data {
		got[m.ID] = true
	}
	for _, preset := range config.DefaultPresets() {
		if !got[preset.ID] {
			t.Errorf("missing preset %q in /v1/models response", preset.ID)
		}
	}
}

func TestInferenceProxyAllowlistAndOfflineBehavior(t *testing.T) {
	h := newTestServer(t, nil)

	allowedOfflinePaths := []string{
		"/v1/chat/completions",
		"/v1/completions",
		"/v1/embeddings",
		"/v1/messages",
		"/v1/messages/count_tokens",
		"/v1/responses",
	}
	for _, path := range allowedOfflinePaths {
		t.Run("POST "+path+" returns 503 gpu_offline", func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:11435"+path, strings.NewReader(`{}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("POST %s: expected 503, got %d: %s", path, rec.Code, rec.Body.String())
			}

			var errResp struct {
				Error struct {
					Type string `json:"type"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
				t.Fatalf("POST %s: invalid json: %v", path, err)
			}
			if errResp.Error.Type != "gpu_offline" {
				t.Fatalf("POST %s: expected error.type=gpu_offline, got %q", path, errResp.Error.Type)
			}
		})
	}

	t.Run("GET /v1/messages returns 405", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:11435/v1/messages", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	notFoundCases := []struct {
		method string
		path   string
		target string
	}{
		{http.MethodPost, "/v1/admin", "http://127.0.0.1:11435/v1/admin"},
		{http.MethodGet, "/metrics", "/metrics"},
	}
	for _, tc := range notFoundCases {
		t.Run(tc.method+" "+tc.path+" returns 404", func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != http.StatusNotFound {
				t.Fatalf("%s %s: expected 404, got %d: %s", tc.method, tc.path, rec.Code, rec.Body.String())
			}
		})
	}

	t.Run("POST evil host blocks DNS rebinding with 403", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://evil.example.com/v1/chat/completions", strings.NewReader(`{}`))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("GET evil host /v1/models returns 403", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://evil.example.com/v1/models", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("POST with forbidden Origin returns 403", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:11435/v1/chat/completions", strings.NewReader(`{}`))
		req.Header.Set("Origin", "https://evil.com")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("POST with allowed local Origin returns 503 gpu_offline", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:11435/v1/messages", strings.NewReader(`{}`))
		req.Header.Set("Origin", "http://127.0.0.1:11435")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503, got %d: %s", rec.Code, rec.Body.String())
		}
		var errResp struct {
			Error struct {
				Type string `json:"type"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
			t.Fatalf("invalid json: %v", err)
		}
		if errResp.Error.Type != "gpu_offline" {
			t.Fatalf("expected error.type=gpu_offline, got %q", errResp.Error.Type)
		}
	})
}
