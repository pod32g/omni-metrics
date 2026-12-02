package web

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

func get(t *testing.T, path string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("%s: status %d", path, rec.Code)
	}
	return rec
}

func TestHandlerServesIndexAndAssets(t *testing.T) {
	cases := []struct {
		path     string
		wantBody string
	}{
		{"/", "omni-metrics"},
		{"/some/spa/route", "omni-metrics"}, // SPA fallback to index.html
		{"/styles.css", "--omni-color-"},    // product layout on Omni UI tokens
		{"/app.js", "renderChartInto"},
	}
	for _, tc := range cases {
		if body := get(t, tc.path).Body.String(); !strings.Contains(body, tc.wantBody) {
			t.Errorf("%s: body missing %q", tc.path, tc.wantBody)
		}
	}
}

func TestPushersViewShips(t *testing.T) {
	cases := []struct{ path, want string }{
		{"/app.js", "renderPushers"},
		{"/", `data-route="pushers"`},
	}
	for _, tc := range cases {
		if body := get(t, tc.path).Body.String(); !strings.Contains(body, tc.want) {
			t.Errorf("%s: missing %q", tc.path, tc.want)
		}
	}
}

func TestQueryUXShips(t *testing.T) {
	cases := []struct{ path, want string }{
		{"/app.js", "renderAutocomplete"}, // autocomplete wiring
		{"/app.js", "renderEmptyQuery"},   // friendly empty-query state
		{"/app.js", `role: "combobox"`},   // the query field is announced as a combobox
		{"/styles.css", ".mx-ac"},         // autocomplete dropdown layout
		{"/styles.css", ".mx-examples"},   // empty-state example queries
	}
	for _, tc := range cases {
		if body := get(t, tc.path).Body.String(); !strings.Contains(body, tc.want) {
			t.Errorf("%s: missing %q", tc.path, tc.want)
		}
	}
}

// The Omni UI bundle is copied in from an omni-ui release tag and never edited
// (ADR 0007). Moving to a new release means copying both files from the new tag
// and updating these hashes and the version.
func TestOmniUIBundleIsTheReleaseUnedited(t *testing.T) {
	cases := []struct{ path, contentType, header, sha string }{
		{"/omni-ui.css", "text/css", "/*! Omni UI CSS 0.4.0 ", "686f8b38c634bedb9b115d3edfef7dacc653e8458d7d21107748b3de2d642847"},
		{"/omni-ui.js", "javascript", "/*! Omni UI JS 0.4.0 ", "c229e8388a4c2f5dec950125b570eb6c33535ba98fe2da5ac7d0b59b0b3f1722"},
	}
	for _, tc := range cases {
		rec := get(t, tc.path)
		// The SPA fallback answers a missing asset with index.html and 200, so check the type too.
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, tc.contentType) {
			t.Errorf("%s: Content-Type %q, want %s", tc.path, ct, tc.contentType)
		}
		body := rec.Body.Bytes()
		if !strings.HasPrefix(string(body), tc.header) {
			t.Errorf("%s: does not start with %q", tc.path, tc.header)
		}
		sum := sha256.Sum256(body)
		if got := hex.EncodeToString(sum[:]); got != tc.sha {
			t.Errorf("%s: sha256 %s, want %s (the bundle must be the release file, unedited)", tc.path, got, tc.sha)
		}
	}
}

// The console is an Omni UI operator console: tint cobalt, operator profile
// (locked dark, so there is no theme toggle), system fonts only (ADR 0003).
func TestIndexIsAnOperatorConsoleOnOmniUI(t *testing.T) {
	html := get(t, "/").Body.String()
	for _, want := range []string{
		`data-tint="cobalt"`,
		`data-profile="operator"`,
		`href="/omni-ui.css"`,
		`src="/omni-ui.js"`,
		`id="mx-confirm"`, // the o-dialog that confirms deletes
	} {
		if !strings.Contains(html, want) {
			t.Errorf("index.html missing %s", want)
		}
	}
	// "Live" is gone too: nothing in the console polls the API, so a static
	// live indicator would claim a state the page does not know.
	for _, gone := range []string{"fonts.googleapis.com", "fonts.gstatic.com", "IBM Plex", "theme-toggle", "data-theme=", "Live ·", `id="live"`} {
		if strings.Contains(html, gone) {
			t.Errorf("index.html still contains %q", gone)
		}
	}
	// omni-ui.css must load before the product stylesheet, which builds on its tokens.
	if strings.Index(html, "/omni-ui.css") > strings.Index(html, "/styles.css") {
		t.Error("omni-ui.css must be linked before styles.css")
	}
}

// The product's own files carry no colours or fonts of their own: every colour
// is an --omni-* semantic token or an Omni UI class (chart-theme.md, ADR 0003).
func TestNoProductColoursOrFonts(t *testing.T) {
	hexColour := regexp.MustCompile(`#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3}(?:[0-9a-fA-F]{2})?)?\b`)
	for _, path := range []string{"/styles.css", "/app.js", "/"} {
		body := get(t, path).Body.String()
		if m := hexColour.FindString(body); m != "" {
			t.Errorf("%s: hard-coded colour %s", path, m)
		}
		for _, banned := range []string{"rgba(", "rgb(", "hsl(", "Plex", "getComputedStyle"} {
			if strings.Contains(body, banned) {
				t.Errorf("%s: contains %q", path, banned)
			}
		}
	}
}
