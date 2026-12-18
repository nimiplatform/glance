package glance

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	nimiCompanionEnvFlag = "GLANCE_NIMI_COMPANION"
	nimiHostKeyEnv       = "GLANCE_NIMI_HOST_KEY"
	nimiBaseURLEnv       = "GLANCE_NIMI_BASE_URL"
	nimiHostKeyHeader    = "X-Nimi-Host-Key"
	nimiReadyPrefix      = "__NIMI_GLANCE_READY__="
	maxValidateBodyBytes = 2 * 1024 * 1024
)

type nimiPageSummary struct {
	Title string `json:"title"`
	Slug  string `json:"slug"`
}

type nimiValidateResponse struct {
	Valid bool              `json:"valid"`
	Error string            `json:"error,omitempty"`
	Pages []nimiPageSummary `json:"pages,omitempty"`
}

type nimiReloadResponse struct {
	OK    bool              `json:"ok"`
	Error string            `json:"error,omitempty"`
	Pages []nimiPageSummary `json:"pages,omitempty"`
}

func isNimiCompanionMode() bool {
	return os.Getenv(nimiCompanionEnvFlag) == "1"
}

func applyNimiCompanionOverrides(cfg *config, baseURL string) {
	cfg.Server.Host = "127.0.0.1"
	cfg.Server.Proxied = false
	cfg.Server.BaseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	// Single-user desktop mode: disable upstream multi-user auth wall when embedded inside Electron.
	cfg.Auth.Users = nil
	cfg.Auth.SecretKey = ""
}

func buildNimiCompanionApplication(yamlContents []byte, baseURL string) (*application, error) {
	cfg, err := newConfigFromYAML(yamlContents)
	if err != nil {
		return nil, err
	}
	applyNimiCompanionOverrides(cfg, baseURL)
	return newApplication(cfg)
}

func summarizeApplicationPages(app *application) []nimiPageSummary {
	pages := make([]nimiPageSummary, 0, len(app.Config.Pages))
	for i := range app.Config.Pages {
		pages = append(pages, nimiPageSummary{
			Title: app.Config.Pages[i].Title,
			Slug:  app.Config.Pages[i].Slug,
		})
	}
	return pages
}

func writeJSONResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

type nimiCompanionServer struct {
	configPath    string
	hostKey       []byte
	baseURL       string
	reloadMu      sync.Mutex
	activeHandler atomic.Pointer[http.Handler]
}

func newNimiCompanionServer(configPath string, hostKey string, baseURL string, initialApp *application) *nimiCompanionServer {
	s := &nimiCompanionServer{
		configPath: configPath,
		hostKey:    []byte(hostKey),
		baseURL:    baseURL,
	}
	h := initialApp.handler()
	s.activeHandler.Store(&h)
	return s
}

func (s *nimiCompanionServer) swapFromYAML(contents []byte) ([]nimiPageSummary, error) {
	s.reloadMu.Lock()
	defer s.reloadMu.Unlock()

	app, err := buildNimiCompanionApplication(contents, s.baseURL)
	if err != nil {
		return nil, err
	}
	h := app.handler()
	s.activeHandler.Store(&h)
	return summarizeApplicationPages(app), nil
}

func (s *nimiCompanionServer) reloadFromDisk() ([]nimiPageSummary, error) {
	contents, _, err := parseYAMLIncludes(s.configPath)
	if err != nil {
		return nil, fmt.Errorf("parsing config: %w", err)
	}
	return s.swapFromYAML(contents)
}

func (s *nimiCompanionServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	provided := []byte(r.Header.Get(nimiHostKeyHeader))
	if len(s.hostKey) == 0 || len(provided) != len(s.hostKey) || subtle.ConstantTimeCompare(provided, s.hostKey) != 1 {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	if r.Method == http.MethodPost && r.URL.Path == "/api/nimi-validate" {
		s.handleValidate(w, r)
		return
	}

	if r.Method == http.MethodPost && r.URL.Path == "/api/nimi-reload" {
		s.handleReload(w)
		return
	}

	handlerPtr := s.activeHandler.Load()
	if handlerPtr == nil || *handlerPtr == nil {
		http.Error(w, "Glance companion is not ready", http.StatusServiceUnavailable)
		return
	}
	(*handlerPtr).ServeHTTP(w, r)
}

func (s *nimiCompanionServer) handleValidate(w http.ResponseWriter, r *http.Request) {
	defer r.Body.Close()
	body, err := io.ReadAll(io.LimitReader(r.Body, maxValidateBodyBytes+1))
	if err != nil {
		writeJSONResponse(w, http.StatusBadRequest, nimiValidateResponse{
			Valid: false,
			Error: fmt.Sprintf("Failed to read YAML body: %v", err),
		})
		return
	}
	if len(body) > maxValidateBodyBytes {
		writeJSONResponse(w, http.StatusRequestEntityTooLarge, nimiValidateResponse{
			Valid: false,
			Error: "Configuration exceeds maximum size of 2 MiB",
		})
		return
	}

	app, err := buildNimiCompanionApplication(body, s.baseURL)
	if err != nil {
		writeJSONResponse(w, http.StatusBadRequest, nimiValidateResponse{
			Valid: false,
			Error: err.Error(),
		})
		return
	}

	writeJSONResponse(w, http.StatusOK, nimiValidateResponse{
		Valid: true,
		Pages: summarizeApplicationPages(app),
	})
}

func (s *nimiCompanionServer) handleReload(w http.ResponseWriter) {
	pages, err := s.reloadFromDisk()
	if err != nil {
		writeJSONResponse(w, http.StatusBadRequest, nimiReloadResponse{
			OK:    false,
			Error: err.Error(),
		})
		return
	}

	writeJSONResponse(w, http.StatusOK, nimiReloadResponse{
		OK:    true,
		Pages: pages,
	})
}

func serveAppNimiCompanion(configPath string) error {
	hostKey := strings.TrimSpace(os.Getenv(nimiHostKeyEnv))
	if len(hostKey) < 32 {
		return errors.New("GLANCE_NIMI_HOST_KEY must be set in Nimi companion mode")
	}
	baseURL := os.Getenv(nimiBaseURLEnv)

	configContents, configIncludes, err := parseYAMLIncludes(configPath)
	if err != nil {
		return fmt.Errorf("parsing config: %w", err)
	}

	initialApp, err := buildNimiCompanionApplication(configContents, baseURL)
	if err != nil {
		return fmt.Errorf("initializing application: %w", err)
	}

	companion := newNimiCompanionServer(configPath, hostKey, baseURL, initialApp)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("listening on loopback: %w", err)
	}
	defer listener.Close()

	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		return errors.New("failed to determine bound loopback TCP port")
	}

	stopWatching, watchErr := configFilesWatcher(
		configPath,
		configContents,
		configIncludes,
		func(newContents []byte) {
			if _, swapErr := companion.swapFromYAML(newContents); swapErr != nil {
				log.Printf("Config has errors (keeping previous live config): %v", swapErr)
			} else {
				log.Println("Config file reloaded cleanly.")
			}
		},
		func(err error) {
			log.Printf("Error watching config files: %v", err)
		},
	)
	if watchErr == nil {
		defer stopWatching()
	} else {
		log.Printf("Config file watcher unavailable (manual reload still supported): %v", watchErr)
	}

	server := http.Server{
		Handler:           companion,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
	}

	// Signal Electron host once listener is bound and ready to accept connections.
	fmt.Fprintf(os.Stdout, "%s{\"ready\":%d}\n", nimiReadyPrefix, tcpAddr.Port)
	_ = os.Stdout.Sync()

	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
