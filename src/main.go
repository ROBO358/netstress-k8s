package main

import (
	"embed"
	"io"
	"io/fs"
	"log"
	"math/rand"
	"net/http"
	"strconv"
	"time"
)

//go:embed static
var staticFiles embed.FS

// A connection is closed when a read brings nothing, or a chunk of a download is not taken, for this long.
var stallTimeout = 30 * time.Second

func main() {
	log.Println("listening on :8080")
	log.Fatal(newServer().ListenAndServe())
}

func newServer() *http.Server {
	staticFS, err := fs.Sub(staticFiles, "static")
	if err != nil {
		log.Fatal(err)
	}

	mux := http.NewServeMux()
	// Listed one by one: a catch-all "GET /" would answer GET /upload with 404 instead of 405.
	for _, path := range []string{"/{$}", "/app.js", "/style.css"} {
		mux.Handle("GET "+path, http.FileServerFS(staticFS))
	}
	mux.HandleFunc("GET /ping", handlePing)
	mux.HandleFunc("GET /download", handleDownload)
	mux.HandleFunc("POST /upload", handleUpload)

	return &http.Server{
		Addr: ":8080",
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			mux.ServeHTTP(w, r)
		}),
		ReadHeaderTimeout: stallTimeout,
		// Longer than Envoy (60s) and cloudflared (90s) keep idle connections, so that a request never meets a
		// connection this side has just closed.
		IdleTimeout: 2 * time.Minute,
	}
}

func handlePing(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(http.StatusNoContent)
}

func handleDownload(w http.ResponseWriter, r *http.Request) {
	mb := 100
	if s := r.URL.Query().Get("size"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 || n > 100000 {
			http.Error(w, "size must be 0 (unlimited) to 100000 MiB", http.StatusBadRequest)
			return
		}
		mb = n
	}
	unlimited := mb == 0

	w.Header().Set("Content-Type", "application/octet-stream")
	if !unlimited {
		w.Header().Set("Content-Length", strconv.Itoa(mb<<20))
	}
	// Writes to a HEAD response never fail, so the loop below would not notice that the client has left.
	if r.Method == http.MethodHead {
		return
	}

	// Divides 1 MiB, so every chunk is a full one.
	// shortcut: a link below 70 kbit/s per stream cannot take a chunk within stallTimeout, shrink it if that matters
	const chunkSize = 256 << 10
	buf := make([]byte, chunkSize)
	rand.Read(buf)

	rc := http.NewResponseController(w)
	for remaining := mb << 20; unlimited || remaining > 0; remaining -= chunkSize {
		rc.SetWriteDeadline(time.Now().Add(stallTimeout))
		if _, err := w.Write(buf); err != nil {
			return
		}
		if err := rc.Flush(); err != nil {
			return
		}
	}
}

type deadlineReader struct {
	io.Reader
	rc *http.ResponseController
}

func (d deadlineReader) Read(p []byte) (int, error) {
	d.rc.SetReadDeadline(time.Now().Add(stallTimeout))
	return d.Reader.Read(p)
}

func handleUpload(w http.ResponseWriter, r *http.Request) {
	n, err := io.Copy(io.Discard, deadlineReader{r.Body, http.NewResponseController(w)})
	if err != nil {
		// Close the connection: a plain return would answer 200 to an upload that stalled halfway.
		panic(http.ErrAbortHandler)
	}

	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(`{"received":` + strconv.FormatInt(n, 10) + `}`))
}
