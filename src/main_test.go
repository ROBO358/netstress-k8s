package main

import (
	"bufio"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func init() { stallTimeout = 300 * time.Millisecond }

func startServer(t *testing.T) *httptest.Server {
	t.Helper()
	ts := httptest.NewUnstartedServer(nil)
	ts.Config = newServer()
	ts.Start()
	return ts
}

func dial(t *testing.T, ts *httptest.Server, request string) net.Conn {
	t.Helper()
	conn, err := net.Dial("tcp", ts.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	if _, err := io.WriteString(conn, request); err != nil {
		t.Fatal(err)
	}
	return conn
}

func TestRoutes(t *testing.T) {
	ts := startServer(t)
	defer ts.Close()

	for _, tc := range []struct {
		method, path string
		status       int
		size         int64
	}{
		{"GET", "/", 200, -1},
		{"GET", "/app.js", 200, -1},
		{"GET", "/style.css", 200, -1},
		{"GET", "/nope", 404, -1},
		{"GET", "/ping", 204, 0},
		{"POST", "/ping", 405, -1},
		{"GET", "/download?size=3", 200, 3 << 20},
		{"GET", "/download", 200, 100 << 20},
		{"GET", "/download?size=abc", 400, -1},
		{"GET", "/download?size=-1", 400, -1},
		{"GET", "/download?size=1.5", 400, -1},
		{"GET", "/download?size=100001", 400, -1},
		{"DELETE", "/download?size=1", 405, -1},
		{"POST", "/upload", 200, -1},
		{"GET", "/upload", 405, -1},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			req, _ := http.NewRequest(tc.method, ts.URL+tc.path, nil)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			n, err := io.Copy(io.Discard, resp.Body)
			if err != nil {
				t.Fatal(err)
			}
			if resp.StatusCode != tc.status {
				t.Errorf("status = %d, want %d", resp.StatusCode, tc.status)
			}
			if tc.size >= 0 && n != tc.size {
				t.Errorf("body = %d bytes, want %d", n, tc.size)
			}
			if v := resp.Header.Get("Access-Control-Allow-Origin"); v != "" {
				t.Errorf("Access-Control-Allow-Origin = %q, want none", v)
			}
			if v := resp.Header.Get("Cache-Control"); v != "no-store" {
				t.Errorf("Cache-Control = %q, want no-store", v)
			}
		})
	}
}

func TestUploadCountsBytes(t *testing.T) {
	ts := startServer(t)
	defer ts.Close()
	resp, err := http.Post(ts.URL+"/upload", "application/octet-stream", strings.NewReader(strings.Repeat("x", 1<<20)))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if body, _ := io.ReadAll(resp.Body); string(body) != `{"received":1048576}` {
		t.Errorf("body = %s", body)
	}
}

func TestHeadOfUnlimitedDownloadReturns(t *testing.T) {
	ts := startServer(t)
	resp, err := http.Head(ts.URL + "/download?size=0")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	closed := make(chan struct{})
	go func() { ts.Close(); close(closed) }() // Close waits for running handlers
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		t.Fatal("the handler is still running")
	}
}

func TestStalledConnectionsAreClosed(t *testing.T) {
	ts := startServer(t)
	defer ts.CloseClientConnections()

	for name, request := range map[string]string{
		"header":   "GET / HTTP/1.1\r\nHost: x\r\n",
		"upload":   "POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nxxx",
		"download": "GET /download?size=0 HTTP/1.1\r\nHost: x\r\n\r\n",
	} {
		t.Run(name, func(t *testing.T) {
			conn := dial(t, ts, request)
			time.Sleep(4 * stallTimeout)
			conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			if _, err := io.Copy(io.Discard, conn); errors.Is(err, os.ErrDeadlineExceeded) {
				t.Error("the server kept the connection open")
			}
		})
	}
}

func TestStalledUploadIsNotReportedAsSuccess(t *testing.T) {
	ts := startServer(t)
	defer ts.CloseClientConnections()
	conn := dial(t, ts, "POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nxxx")
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if resp, err := http.ReadResponse(bufio.NewReader(conn), nil); err == nil {
		t.Errorf("got %s for an incomplete upload", resp.Status)
	}
}

func TestProgressingTransfersOutliveTheTimeout(t *testing.T) {
	ts := startServer(t)
	defer ts.CloseClientConnections()

	t.Run("download", func(t *testing.T) {
		resp, err := http.Get(ts.URL + "/download?size=0")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		buf := make([]byte, 1<<20)
		for start := time.Now(); time.Since(start) < 3*stallTimeout; {
			if _, err := io.ReadFull(resp.Body, buf); err != nil {
				t.Fatalf("cut after %v: %v", time.Since(start), err)
			}
		}
	})

	t.Run("upload", func(t *testing.T) {
		r, w := io.Pipe()
		go func() {
			for range 9 {
				io.WriteString(w, "x")
				time.Sleep(stallTimeout / 3)
			}
			w.Close()
		}()
		resp, err := http.Post(ts.URL+"/upload", "application/octet-stream", r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if body, _ := io.ReadAll(resp.Body); string(body) != `{"received":9}` {
			t.Errorf("%s, body = %s", resp.Status, body)
		}
	})
}

func TestConnectionIsReusableAfterDeadline(t *testing.T) {
	ts := startServer(t)
	defer ts.Close()
	conn := dial(t, ts, "GET /download?size=1 HTTP/1.1\r\nHost: x\r\n\r\n")
	r := bufio.NewReader(conn)
	resp, err := http.ReadResponse(r, nil)
	if err != nil {
		t.Fatal(err)
	}
	io.Copy(io.Discard, resp.Body)

	time.Sleep(2 * stallTimeout)
	io.WriteString(conn, "GET /ping HTTP/1.1\r\nHost: x\r\n\r\n")
	if resp, err = http.ReadResponse(r, nil); err != nil || resp.StatusCode != http.StatusNoContent {
		t.Fatalf("second request: %v, %v", resp, err)
	}
}
