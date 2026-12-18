package glance

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const sampleValidGlanceYAML = `
pages:
  - name: Home
    columns:
      - size: full
        widgets:
          - type: clock
            hour-format: 24h
`

const sampleAuthGlanceYAML = `
auth:
  secret-key: "12345678901234567890123456789012"
  users:
    alice:
      password: "supersecretpassword"
pages:
  - name: Private
    columns:
      - size: full
        widgets:
          - type: calendar
`

func TestNimiCompanionRequiresHostKey(t *testing.T) {
	app, err := buildNimiCompanionApplication([]byte(sampleValidGlanceYAML), "/__glance")
	if err != nil {
		t.Fatalf("failed to build sample app: %v", err)
	}

	srv := newNimiCompanionServer("glance.yml", "0123456789abcdef0123456789abcdef", "/__glance", app)

	reqNoKey := httptest.NewRequest(http.MethodGet, "/api/healthz", nil)
	recNoKey := httptest.NewRecorder()
	srv.ServeHTTP(recNoKey, reqNoKey)
	if recNoKey.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without host key, got %d", recNoKey.Code)
	}

	reqBadKey := httptest.NewRequest(http.MethodGet, "/api/healthz", nil)
	reqBadKey.Header.Set(nimiHostKeyHeader, "wrong-key")
	recBadKey := httptest.NewRecorder()
	srv.ServeHTTP(recBadKey, reqBadKey)
	if recBadKey.Code != http.StatusForbidden {
		t.Fatalf("expected 403 with wrong host key, got %d", recBadKey.Code)
	}

	reqValid := httptest.NewRequest(http.MethodGet, "/api/healthz", nil)
	reqValid.Header.Set(nimiHostKeyHeader, "0123456789abcdef0123456789abcdef")
	recValid := httptest.NewRecorder()
	srv.ServeHTTP(recValid, reqValid)
	if recValid.Code != http.StatusOK {
		t.Fatalf("expected 200 with valid host key, got %d", recValid.Code)
	}
}

func TestNimiCompanionForcesBaseURLAndDisablesAuthWall(t *testing.T) {
	app, err := buildNimiCompanionApplication([]byte(sampleAuthGlanceYAML), "/__glance/")
	if err != nil {
		t.Fatalf("failed to build auth-stripped app: %v", err)
	}
	if app.RequiresAuth {
		t.Fatalf("expected single-user companion mode to disable upstream auth wall")
	}
	if app.Config.Server.BaseURL != "/__glance" {
		t.Fatalf("expected forced BaseURL /__glance, got %q", app.Config.Server.BaseURL)
	}

	srv := newNimiCompanionServer("glance.yml", "0123456789abcdef0123456789abcdef", "/__glance", app)
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set(nimiHostKeyHeader, "0123456789abcdef0123456789abcdef")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for root page, got %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `href="/__glance/private"`) || !strings.Contains(rec.Body.String(), `/__glance/static/`) {
		t.Fatalf("expected rendered HTML to prefix links and static assets with /__glance")
	}
}

func TestNimiCompanionValidateAndReload(t *testing.T) {
	tmpDir := t.TempDir()
	cfgPath := filepath.Join(tmpDir, "glance.yml")
	if err := os.WriteFile(cfgPath, []byte(sampleValidGlanceYAML), 0o600); err != nil {
		t.Fatalf("failed to write temp config: %v", err)
	}

	app, err := buildNimiCompanionApplication([]byte(sampleValidGlanceYAML), "/__glance")
	if err != nil {
		t.Fatalf("failed to build app: %v", err)
	}
	hostKey := "0123456789abcdef0123456789abcdef"
	srv := newNimiCompanionServer(cfgPath, hostKey, "/__glance", app)

	// Validate invalid YAML
	invalidReq := httptest.NewRequest(http.MethodPost, "/api/nimi-validate", bytes.NewBufferString("pages: []\n"))
	invalidReq.Header.Set(nimiHostKeyHeader, hostKey)
	invalidRec := httptest.NewRecorder()
	srv.ServeHTTP(invalidRec, invalidReq)
	if invalidRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid YAML, got %d", invalidRec.Code)
	}

	// Validate valid updated YAML
	updatedYAML := `
pages:
  - name: Briefing Hub
    columns:
      - size: full
        widgets:
          - type: clock
            hour-format: 12h
`
	validReq := httptest.NewRequest(http.MethodPost, "/api/nimi-validate", bytes.NewBufferString(updatedYAML))
	validReq.Header.Set(nimiHostKeyHeader, hostKey)
	validRec := httptest.NewRecorder()
	srv.ServeHTTP(validRec, validReq)
	if validRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid YAML, got %d (%s)", validRec.Code, validRec.Body.String())
	}

	var validateResp nimiValidateResponse
	if err := json.Unmarshal(validRec.Body.Bytes(), &validateResp); err != nil {
		t.Fatalf("failed to parse validate response: %v", err)
	}
	if !validateResp.Valid || len(validateResp.Pages) != 1 || validateResp.Pages[0].Title != "Briefing Hub" {
		t.Fatalf("unexpected validate response: %+v", validateResp)
	}

	// Write updated YAML to disk and reload
	if err := os.WriteFile(cfgPath, []byte(updatedYAML), 0o600); err != nil {
		t.Fatalf("failed to update temp config: %v", err)
	}
	reloadReq := httptest.NewRequest(http.MethodPost, "/api/nimi-reload", nil)
	reloadReq.Header.Set(nimiHostKeyHeader, hostKey)
	reloadRec := httptest.NewRecorder()
	srv.ServeHTTP(reloadRec, reloadReq)
	if reloadRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for reload, got %d (%s)", reloadRec.Code, reloadRec.Body.String())
	}

	pageReq := httptest.NewRequest(http.MethodGet, "/", nil)
	pageReq.Header.Set(nimiHostKeyHeader, hostKey)
	pageRec := httptest.NewRecorder()
	srv.ServeHTTP(pageRec, pageReq)
	if !strings.Contains(pageRec.Body.String(), "Briefing Hub") {
		t.Fatalf("expected reloaded page to serve updated title")
	}
}
