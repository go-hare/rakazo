package rakazo

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"time"
)

// Login starts a local callback listener and prints the Rakazo login URL.
func Login(ctx context.Context, server, name string) error {
	base, err := url.Parse(server)
	if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Host == "" {
		return fmt.Errorf("invalid server URL: %q", server)
	}
	origin := base.Scheme + "://" + base.Host

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer ln.Close()

	done := make(chan error, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		token := r.URL.Query().Get("token")
		if token == "" {
			http.Error(w, "missing token", http.StatusBadRequest)
			return
		}
		if err := WriteConfig(DaemonConfig{Server: origin, Token: token, Name: name}); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			done <- err
			return
		}
		fmt.Println("已登录", origin)
		_, _ = w.Write([]byte("这台电脑已连到你的账号，可以关闭这个页面。"))
		select {
		case done <- nil:
		default:
		}
	})

	srv := &http.Server{Handler: mux}
	go func() {
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			select {
			case done <- err:
			default:
			}
		}
	}()

	callback := fmt.Sprintf("http://127.0.0.1:%d", ln.Addr().(*net.TCPAddr).Port)
	page, _ := url.Parse(origin + "/daemon/login")
	q := page.Query()
	q.Set("callback", callback)
	q.Set("name", name)
	page.RawQuery = q.Encode()

	fmt.Println("在浏览器里打开：")
	fmt.Println(page.String())

	var result error
	select {
	case <-ctx.Done():
		result = ctx.Err()
	case result = <-done:
	}

	shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
	return result
}
