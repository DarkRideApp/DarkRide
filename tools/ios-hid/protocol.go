package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"strings"
	"time"

	"github.com/danielpaulus/go-ios/ios/hid"
)

// The wire protocol between DarkRide and this helper: one JSON object per line.
//
// The helper writes one event line first:
//
//	{"event":"ready","services":["com.apple.coredevice.hid.indigo", ...]}
//	{"event":"error","code":"SERVICE_MISSING","error":"...","services":[...]}
//
// and exits after an error event. After "ready" it reads requests from stdin
//
//	{"id":1,"op":"tap","x":0.5,"y":0.5}
//	{"id":2,"op":"swipe","x":0.5,"y":0.99,"toX":0.5,"toY":0.4,"ms":300,"edge":"bottom"}
//	{"id":3,"op":"press","x":0.2,"y":0.3,"ms":1000}
//	{"id":4,"op":"button","name":"home"}
//
// and answers each, in order, with {"id":1,"ok":true} or {"id":1,"ok":false,"error":"..."}.
// Points are normalized, 0..1, in the display's native portrait axes. When the
// device connection breaks, the helper answers the request that hit it, writes
// {"event":"lost","error":"..."} and exits, so the caller starts a fresh one.

// Request is one line DarkRide sends.
type Request struct {
	ID   int64   `json:"id"`
	Op   string  `json:"op"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	ToX  float64 `json:"toX"`
	ToY  float64 `json:"toY"`
	Ms   int     `json:"ms"`
	Edge string  `json:"edge"`
	Name string  `json:"name"`
}

// Response answers one Request.
type Response struct {
	ID    int64  `json:"id"`
	OK    bool   `json:"ok"`
	Error string `json:"error,omitempty"`
}

// Event is a line not tied to a request: ready, error or lost.
type Event struct {
	Event    string   `json:"event"`
	Code     string   `json:"code,omitempty"`
	Error    string   `json:"error,omitempty"`
	Services []string `json:"services,omitempty"`
}

// Digitizer is the part of hid.DigitizerSession the helper uses.
type Digitizer interface {
	TouchDown(p hid.NormalizedPoint, edge hid.Edge) error
	TouchMove(p hid.NormalizedPoint) error
	TouchUp(p hid.NormalizedPoint) error
	Close() error
}

// ButtonPresser is the part of hid.Controls the helper uses.
type ButtonPresser interface {
	PressButton(b hid.Button, hold time.Duration) error
}

const (
	// tapHoldMs is how long a tap keeps the finger down. A real tap lasts
	// 50-100 ms; an instant down/up also worked on iOS 27.2.1, but some
	// controls ignore contacts shorter than a frame.
	tapHoldMs = 40
	// moveEveryMs is the swipe's step: one move per 60 Hz frame.
	moveEveryMs = 16
	// maxGestureMs bounds a swipe or long press, so a bad request cannot hold
	// the screen for minutes.
	maxGestureMs = 60_000
)

// errLost marks a failure of the device connection, after which the session is useless.
type errLost struct{ err error }

func (e errLost) Error() string { return e.err.Error() }

// Server runs requests against a digitizer. Buttons open their own connection on first use.
type Server struct {
	Digitizer Digitizer
	// OpenButtons connects to the device's button controls. Called at most once, on the first button request.
	OpenButtons func() (ButtonPresser, error)
	Sleep       func(time.Duration)

	buttons ButtonPresser
}

func parseEdge(s string) (hid.Edge, error) {
	switch strings.ToLower(s) {
	case "", "none":
		return hid.EdgeNone, nil
	case "top":
		return hid.EdgeTop, nil
	case "left":
		return hid.EdgeLeft, nil
	case "bottom":
		return hid.EdgeBottom, nil
	case "right":
		return hid.EdgeRight, nil
	}
	return hid.EdgeNone, fmt.Errorf("unknown edge %q, expected none, top, left, bottom or right", s)
}

func point(x, y float64) (hid.NormalizedPoint, error) {
	if math.IsNaN(x) || math.IsNaN(y) || x < 0 || x > 1 || y < 0 || y > 1 {
		return hid.NormalizedPoint{}, fmt.Errorf("point (%v, %v) is outside 0..1", x, y)
	}
	return hid.NormalizedPoint{X: x, Y: y}, nil
}

func duration(ms int) (time.Duration, error) {
	if ms < 0 || ms > maxGestureMs {
		return 0, fmt.Errorf("duration %d ms is outside 0..%d", ms, maxGestureMs)
	}
	return time.Duration(ms) * time.Millisecond, nil
}

// lost wraps a device error so Serve knows to stop.
func lost(err error) error {
	if err == nil {
		return nil
	}
	return errLost{err}
}

// Handle runs one request. An errLost means the device connection is gone.
func (s *Server) Handle(r Request) error {
	switch r.Op {
	case "tap":
		p, err := point(r.X, r.Y)
		if err != nil {
			return err
		}
		return s.gesture(p, p, hid.EdgeNone, tapHoldMs*time.Millisecond, false)
	case "press":
		p, err := point(r.X, r.Y)
		if err != nil {
			return err
		}
		d, err := duration(r.Ms)
		if err != nil {
			return err
		}
		return s.gesture(p, p, hid.EdgeNone, d, false)
	case "swipe":
		from, err := point(r.X, r.Y)
		if err != nil {
			return err
		}
		to, err := point(r.ToX, r.ToY)
		if err != nil {
			return err
		}
		edge, err := parseEdge(r.Edge)
		if err != nil {
			return err
		}
		d, err := duration(r.Ms)
		if err != nil {
			return err
		}
		return s.gesture(from, to, edge, d, true)
	case "button":
		b, err := hid.ParseButton(r.Name)
		if err != nil {
			return err
		}
		hold, err := duration(r.Ms)
		if err != nil {
			return err
		}
		if s.buttons == nil {
			if s.OpenButtons == nil {
				return fmt.Errorf("buttons are not available")
			}
			bp, err := s.OpenButtons()
			if err != nil {
				return lost(fmt.Errorf("connecting to the button controls: %w", err))
			}
			s.buttons = bp
		}
		// Zero hold is the button's own click length.
		return lost(s.buttons.PressButton(b, hold))
	}
	return fmt.Errorf("unknown op %q", r.Op)
}

// gesture puts a finger down at from, moves it to to over d (in 60 Hz steps
// when move is set, otherwise holds it still), and lifts it. The finger is
// lifted even when a move fails, so the device never keeps a stuck contact.
func (s *Server) gesture(from, to hid.NormalizedPoint, edge hid.Edge, d time.Duration, move bool) error {
	if err := s.Digitizer.TouchDown(from, edge); err != nil {
		return lost(err)
	}
	last := from
	if move {
		steps := int(d / (moveEveryMs * time.Millisecond))
		if steps < 2 {
			steps = 2
		}
		step := d / time.Duration(steps)
		for i := 1; i <= steps; i++ {
			t := float64(i) / float64(steps)
			p := hid.NormalizedPoint{X: from.X + (to.X-from.X)*t, Y: from.Y + (to.Y-from.Y)*t}
			s.Sleep(step)
			if err := s.Digitizer.TouchMove(p); err != nil {
				_ = s.Digitizer.TouchUp(last)
				return lost(err)
			}
			last = p
		}
	} else if d > 0 {
		s.Sleep(d)
	}
	return lost(s.Digitizer.TouchUp(last))
}

// Serve answers requests from in until in closes or the device is lost.
// It returns the error that lost the device, or nil on a clean end.
func (s *Server) Serve(in io.Reader, out io.Writer) error {
	enc := json.NewEncoder(out)
	scanner := bufio.NewScanner(in)
	scanner.Buffer(make([]byte, 64*1024), 64*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var r Request
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			_ = enc.Encode(Response{ID: 0, OK: false, Error: fmt.Sprintf("bad request: %v", err)})
			continue
		}
		err := s.Handle(r)
		if err == nil {
			_ = enc.Encode(Response{ID: r.ID, OK: true})
			continue
		}
		_ = enc.Encode(Response{ID: r.ID, OK: false, Error: err.Error()})
		if _, isLost := err.(errLost); isLost {
			_ = enc.Encode(Event{Event: "lost", Error: err.Error()})
			return err
		}
	}
	return scanner.Err()
}
