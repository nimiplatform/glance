package glance

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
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

func makeTestRSSXML(title, itemTitle, itemLink string) string {
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>%s</title>
    <link>http://127.0.0.1/</link>
    <description>Synthetic loopback feed</description>
    <item>
      <title>%s</title>
      <link>%s</link>
      <pubDate>Mon, 22 Dec 2026 02:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`, title, itemTitle, itemLink)
}

func TestNimiCompanionLoopbackFeedComposeAndReloadRefresh(t *testing.T) {
	var revision atomic.Int32
	revision.Store(1)

	feedServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/rss+xml; charset=utf-8")
		if revision.Load() == 1 {
			_, _ = w.Write([]byte(makeTestRSSXML("Local Wire", "Loopback Dispatch Alpha", "http://127.0.0.1/alpha")))
			return
		}
		_, _ = w.Write([]byte(makeTestRSSXML("Local Wire", "Loopback Dispatch Beta", "http://127.0.0.1/beta")))
	}))
	defer feedServer.Close()

	tmpDir := t.TempDir()
	cfgPath := filepath.Join(tmpDir, "glance.yml")
	yamlV1 := fmt.Sprintf(`pages:
  - name: Home
    columns:
      - size: full
        widgets:
          - type: rss
            title: Local Dispatch
            cache: 1h
            feeds:
              - url: %s
                title: Local Wire
`, feedServer.URL)
	if err := os.WriteFile(cfgPath, []byte(yamlV1), 0o600); err != nil {
		t.Fatalf("failed to write config: %v", err)
	}

	app, err := buildNimiCompanionApplication([]byte(yamlV1), "/__glance")
	if err != nil {
		t.Fatalf("failed to build app: %v", err)
	}
	hostKey := "0123456789abcdef0123456789abcdef"
	srv := newNimiCompanionServer(cfgPath, hostKey, "/__glance", app)

	req1 := httptest.NewRequest(http.MethodGet, "/api/pages/home/content/", nil)
	req1.Header.Set(nimiHostKeyHeader, hostKey)
	rec1 := httptest.NewRecorder()
	srv.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("expected 200 for initial content, got %d", rec1.Code)
	}
	body1 := rec1.Body.String()
	if !strings.Contains(body1, "Loopback Dispatch Alpha") {
		t.Fatalf("expected initial feed item in rendered content, got: %s", body1)
	}
	if !strings.Contains(body1, `data-last-updated="`) || !strings.Contains(body1, `data-widget-timestamp="updated"`) {
		t.Fatalf("expected truthful updated timestamp in rendered widget, got: %s", body1)
	}

	// Update feed server and trigger config reload to verify content refresh
	revision.Store(2)
	reloadReq := httptest.NewRequest(http.MethodPost, "/api/nimi-reload", nil)
	reloadReq.Header.Set(nimiHostKeyHeader, hostKey)
	reloadRec := httptest.NewRecorder()
	srv.ServeHTTP(reloadRec, reloadReq)
	if reloadRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for reload, got %d (%s)", reloadRec.Code, reloadRec.Body.String())
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/pages/home/content/", nil)
	req2.Header.Set(nimiHostKeyHeader, hostKey)
	rec2 := httptest.NewRecorder()
	srv.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 after reload, got %d", rec2.Code)
	}
	body2 := rec2.Body.String()
	if !strings.Contains(body2, "Loopback Dispatch Beta") {
		t.Fatalf("expected refreshed feed item after reload, got: %s", body2)
	}
	if strings.Contains(body2, "Loopback Dispatch Alpha") {
		t.Fatalf("expected stale item to be replaced on reload, got: %s", body2)
	}
}

func TestNimiCompanionUnreachableDataSourceDisplaysActualStatusAndTimestamp(t *testing.T) {
	// Case 1: Upstream returns 503 on initial fetch -> ERROR + actual failure + Last checked + No data retrieved (no fake items)
	failingFeed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "upstream down", http.StatusServiceUnavailable)
	}))
	defer failingFeed.Close()

	// Also grab a guaranteed closed loopback port for connection-refused monitor test
	closedLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("failed to bind temp listener: %v", err)
	}
	closedAddr := closedLn.Addr().String()
	_ = closedLn.Close()

	healthySite := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer healthySite.Close()

	yamlUnreachable := fmt.Sprintf(`pages:
  - name: Home
    columns:
      - size: full
        widgets:
          - type: rss
            title: Broken Feed
            feeds:
              - url: %s
                title: Failing Source
          - type: monitor
            title: Service Health
            sites:
              - title: Healthy Loopback
                url: %s
              - title: Down Service
                url: http://%s/health
`, failingFeed.URL, healthySite.URL, closedAddr)

	app, err := buildNimiCompanionApplication([]byte(yamlUnreachable), "/__glance")
	if err != nil {
		t.Fatalf("failed to build unreachable test app: %v", err)
	}
	hostKey := "0123456789abcdef0123456789abcdef"
	srv := newNimiCompanionServer("glance.yml", hostKey, "/__glance", app)

	req := httptest.NewRequest(http.MethodGet, "/api/pages/home/content/", nil)
	req.Header.Set(nimiHostKeyHeader, hostKey)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 page content even when upstream fails, got %d", rec.Code)
	}
	body := rec.Body.String()

	// RSS widget must show real failure (Failing Source + 503) and truthful checked timestamp with no data retrieved
	if !strings.Contains(body, "Failing Source") || !strings.Contains(body, "503") {
		t.Fatalf("expected actual unreachable failure details for RSS feed, got: %s", body)
	}
	if !strings.Contains(body, `data-last-checked="`) || !strings.Contains(body, "Last checked:") || !strings.Contains(body, "No data retrieved") {
		t.Fatalf("expected truthful checked timestamp and 'No data retrieved' on unreachable feed, got: %s", body)
	}
	// Monitor widget must show Healthy Loopback OK and Down Service visibly Unreachable with actual error
	if !strings.Contains(body, "Healthy Loopback") || !strings.Contains(body, "Down Service") || !strings.Contains(body, "Unreachable:") {
		t.Fatalf("expected truthful monitor status including visible Unreachable state, got: %s", body)
	}
}

func TestNimiCompanionStaleCacheShowsUnreachableBannerAndTruthfulTimestamps(t *testing.T) {
	var failNow atomic.Bool

	flakyFeed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failNow.Load() {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/rss+xml; charset=utf-8")
		_, _ = w.Write([]byte(makeTestRSSXML("Flaky Wire", "Verified Real Story", "http://127.0.0.1/real")))
	}))
	defer flakyFeed.Close()

	yamlFlaky := fmt.Sprintf(`pages:
  - name: Home
    columns:
      - size: full
        widgets:
          - type: rss
            title: Flaky Feed
            cache: 1m
            feeds:
              - url: %s
                title: Flaky Wire
`, flakyFeed.URL)

	app, err := buildNimiCompanionApplication([]byte(yamlFlaky), "/__glance")
	if err != nil {
		t.Fatalf("failed to build flaky app: %v", err)
	}
	hostKey := "0123456789abcdef0123456789abcdef"
	srv := newNimiCompanionServer("glance.yml", hostKey, "/__glance", app)

	// First fetch succeeds and records truthful LastUpdatedAt
	req1 := httptest.NewRequest(http.MethodGet, "/api/pages/home/content/", nil)
	req1.Header.Set(nimiHostKeyHeader, hostKey)
	rec1 := httptest.NewRecorder()
	srv.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK || !strings.Contains(rec1.Body.String(), "Verified Real Story") {
		t.Fatalf("expected initial fetch to succeed with real story, got: %d %s", rec1.Code, rec1.Body.String())
	}

	rssW, ok := app.Config.Pages[0].Columns[0].Widgets[0].(*rssWidget)
	if !ok {
		t.Fatalf("expected *rssWidget")
	}
	// Backdate LastUpdatedAt by 2 minutes and expire cache window so refresh runs deterministically
	cachedAt := time.Now().UTC().Add(-2 * time.Minute).Truncate(time.Second)
	rssW.LastUpdatedAt = cachedAt
	rssW.nextUpdate = time.Now().Add(-time.Second)

	// Upstream goes down; next content request re-attempts and fails
	failNow.Store(true)

	req2 := httptest.NewRequest(http.MethodGet, "/api/pages/home/content/", nil)
	req2.Header.Set(nimiHostKeyHeader, hostKey)
	rec2 := httptest.NewRecorder()
	srv.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 with stale warning banner, got %d", rec2.Code)
	}
	body2 := rec2.Body.String()
	if !strings.Contains(body2, `data-widget-status="error"`) || !strings.Contains(body2, "Source unreachable:") || !strings.Contains(body2, "503") {
		t.Fatalf("expected visible unreachable banner with actual 503 error on failed refresh, got: %s", body2)
	}
	if !strings.Contains(body2, "Showing cached data from") || !strings.Contains(body2, cachedAt.Format(time.RFC3339)) {
		t.Fatalf("expected truthful preserved cached data timestamp %s, got: %s", cachedAt.Format(time.RFC3339), body2)
	}
	if !strings.Contains(body2, "Last checked:") || !rssW.LastAttemptedAt.After(cachedAt) {
		t.Fatalf("expected newer LastAttemptedAt after failed refresh, got: %s", body2)
	}
	if !strings.Contains(body2, "Verified Real Story") {
		t.Fatalf("expected real cached story to remain visible without fabricating replacements, got: %s", body2)
	}
}
