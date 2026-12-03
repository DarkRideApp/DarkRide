package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/danielpaulus/go-ios/ios/hid"
)

type call struct {
	op   string
	p    hid.NormalizedPoint
	edge hid.Edge
}

type fakeDigitizer struct {
	calls   []call
	failOn  string // "down", "move" or "up"
	failNth int    // fail the nth call of failOn (1-based)
	seen    map[string]int
	closed  bool
}

func (f *fakeDigitizer) hit(op string) error {
	if f.seen == nil {
		f.seen = map[string]int{}
	}
	f.seen[op]++
	if op == f.failOn && f.seen[op] == f.failNth {
		return errors.New("connection reset")
	}
	return nil
}

func (f *fakeDigitizer) TouchDown(p hid.NormalizedPoint, e hid.Edge) error {
	f.calls = append(f.calls, call{"down", p, e})
	return f.hit("down")
}
func (f *fakeDigitizer) TouchMove(p hid.NormalizedPoint) error {
	f.calls = append(f.calls, call{"move", p, 0})
	return f.hit("move")
}
func (f *fakeDigitizer) TouchUp(p hid.NormalizedPoint) error {
	f.calls = append(f.calls, call{"up", p, 0})
	return f.hit("up")
}
func (f *fakeDigitizer) Close() error { f.closed = true; return nil }

type fakeButtons struct {
	pressed []string
	holds   []time.Duration
}

func (b *fakeButtons) PressButton(btn hid.Button, hold time.Duration) error {
	b.pressed = append(b.pressed, btn.String())
	b.holds = append(b.holds, hold)
	return nil
}

func newServer() (*Server, *fakeDigitizer, *fakeButtons, *[]time.Duration) {
	d := &fakeDigitizer{}
	b := &fakeButtons{}
	var slept []time.Duration
	s := &Server{
		Digitizer:   d,
		OpenButtons: func() (ButtonPresser, error) { return b, nil },
		Sleep:       func(t time.Duration) { slept = append(slept, t) },
	}
	return s, d, b, &slept
}

func total(ds []time.Duration) time.Duration {
	var t time.Duration
	for _, d := range ds {
		t += d
	}
	return t
}

func TestTapIsDownHoldUpAtOnePoint(t *testing.T) {
	s, d, _, slept := newServer()
	if err := s.Handle(Request{Op: "tap", X: 0.25, Y: 0.75}); err != nil {
		t.Fatal(err)
	}
	p := hid.NormalizedPoint{X: 0.25, Y: 0.75}
	want := []call{{"down", p, hid.EdgeNone}, {"up", p, 0}}
	if fmt.Sprint(d.calls) != fmt.Sprint(want) {
		t.Fatalf("calls = %v, want %v", d.calls, want)
	}
	if total(*slept) != tapHoldMs*time.Millisecond {
		t.Fatalf("held %v", total(*slept))
	}
}

func TestPressHoldsForItsDuration(t *testing.T) {
	s, d, _, slept := newServer()
	if err := s.Handle(Request{Op: "press", X: 0.5, Y: 0.5, Ms: 1000}); err != nil {
		t.Fatal(err)
	}
	if len(d.calls) != 2 || total(*slept) != time.Second {
		t.Fatalf("calls %v, slept %v", d.calls, total(*slept))
	}
}

func TestSwipeMovesInFrameStepsAndEndsAtTarget(t *testing.T) {
	s, d, _, slept := newServer()
	err := s.Handle(Request{Op: "swipe", X: 0.5, Y: 0.99, ToX: 0.5, ToY: 0.4, Ms: 320, Edge: "bottom"})
	if err != nil {
		t.Fatal(err)
	}
	if d.calls[0].op != "down" || d.calls[0].edge != hid.EdgeBottom {
		t.Fatalf("first call %v, want down on the bottom edge", d.calls[0])
	}
	moves := 0
	for _, c := range d.calls {
		if c.op == "move" {
			moves++
		}
	}
	if moves != 20 { // 320 ms / 16 ms
		t.Fatalf("%d moves, want 20", moves)
	}
	last := d.calls[len(d.calls)-1]
	if last.op != "up" || last.p.Y != 0.4 || last.p.X != 0.5 {
		t.Fatalf("last call %v, want up at the target", last)
	}
	if total(*slept) != 320*time.Millisecond {
		t.Fatalf("slept %v, want 320ms", total(*slept))
	}
}

func TestZeroLengthSwipeStillMoves(t *testing.T) {
	s, d, _, _ := newServer()
	if err := s.Handle(Request{Op: "swipe", X: 0.1, Y: 0.1, ToX: 0.9, ToY: 0.9}); err != nil {
		t.Fatal(err)
	}
	if len(d.calls) != 4 { // down, 2 moves, up
		t.Fatalf("calls %v", d.calls)
	}
}

func TestBadInputIsRejectedWithoutTouching(t *testing.T) {
	cases := []Request{
		{Op: "tap", X: 1.5, Y: 0.5},
		{Op: "tap", X: -0.1, Y: 0.5},
		{Op: "swipe", X: 0.5, Y: 0.5, ToX: 0.5, ToY: 2},
		{Op: "swipe", X: 0.5, Y: 0.5, ToX: 0.5, ToY: 0.4, Edge: "middle"},
		{Op: "press", X: 0.5, Y: 0.5, Ms: maxGestureMs + 1},
		{Op: "press", X: 0.5, Y: 0.5, Ms: -1},
		{Op: "button", Name: "volumeUp2"},
		{Op: "pinch"},
	}
	for _, r := range cases {
		s, d, _, _ := newServer()
		err := s.Handle(r)
		if err == nil {
			t.Errorf("%+v: no error", r)
		}
		var l errLost
		if errors.As(err, &l) {
			t.Errorf("%+v: input error reported as a lost connection", r)
		}
		if len(d.calls) != 0 {
			t.Errorf("%+v: touched the device: %v", r, d.calls)
		}
	}
}

func TestButtonsOpenOnceAndUseGoIosNames(t *testing.T) {
	s, _, b, _ := newServer()
	opened := 0
	inner := s.OpenButtons
	s.OpenButtons = func() (ButtonPresser, error) { opened++; return inner() }
	for _, name := range []string{"home", "VolumeUp", "volumedown", "lock"} {
		if err := s.Handle(Request{Op: "button", Name: name}); err != nil {
			t.Fatal(err)
		}
	}
	if opened != 1 {
		t.Fatalf("opened the controls %d times", opened)
	}
	if strings.Join(b.pressed, ",") != "home,volumeup,volumedown,lock" {
		t.Fatalf("pressed %v", b.pressed)
	}
	if b.holds[0] != 0 {
		t.Fatalf("hold %v, want 0 (the button's own click)", b.holds[0])
	}
}

func TestAFailedMoveStillLiftsTheFinger(t *testing.T) {
	s, d, _, _ := newServer()
	d.failOn, d.failNth = "move", 3
	err := s.Handle(Request{Op: "swipe", X: 0.5, Y: 0.9, ToX: 0.5, ToY: 0.1, Ms: 160})
	var l errLost
	if !errors.As(err, &l) {
		t.Fatalf("err = %v, want a lost connection", err)
	}
	last := d.calls[len(d.calls)-1]
	if last.op != "up" {
		t.Fatalf("last call %v, want up", last)
	}
}

func lines(t *testing.T, out *bytes.Buffer) []map[string]any {
	t.Helper()
	var got []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("not JSON: %q", l)
		}
		got = append(got, m)
	}
	return got
}

func TestServeAnswersEachLineInOrder(t *testing.T) {
	s, _, _, _ := newServer()
	in := strings.NewReader(`{"id":1,"op":"tap","x":0.5,"y":0.5}

not json
{"id":2,"op":"tap","x":5,"y":0.5}
{"id":3,"op":"button","name":"home"}
`)
	var out bytes.Buffer
	if err := s.Serve(in, &out); err != nil {
		t.Fatal(err)
	}
	got := lines(t, &out)
	if len(got) != 4 {
		t.Fatalf("got %d lines: %v", len(got), got)
	}
	if got[0]["id"] != 1.0 || got[0]["ok"] != true {
		t.Errorf("line 1 = %v", got[0])
	}
	if got[1]["ok"] != false || !strings.Contains(got[1]["error"].(string), "bad request") {
		t.Errorf("line 2 = %v", got[1])
	}
	if got[2]["id"] != 2.0 || got[2]["ok"] != false {
		t.Errorf("line 3 = %v", got[2])
	}
	if got[3]["id"] != 3.0 || got[3]["ok"] != true {
		t.Errorf("line 4 = %v", got[3])
	}
}

func TestServeStopsWithALostEventWhenTheDeviceGoes(t *testing.T) {
	s, d, _, _ := newServer()
	d.failOn, d.failNth = "down", 2
	in := strings.NewReader(`{"id":1,"op":"tap","x":0.5,"y":0.5}
{"id":2,"op":"tap","x":0.5,"y":0.5}
{"id":3,"op":"tap","x":0.5,"y":0.5}
`)
	var out bytes.Buffer
	err := s.Serve(in, &out)
	var l errLost
	if !errors.As(err, &l) {
		t.Fatalf("err = %v, want lost", err)
	}
	got := lines(t, &out)
	if len(got) != 3 || got[1]["ok"] != false || got[2]["event"] != "lost" {
		t.Fatalf("lines = %v", got)
	}
}

func TestRunWithoutUdidReportsAUsageError(t *testing.T) {
	t.Setenv("GO_IOS_UDID", "")
	var out, errOut bytes.Buffer
	code := run(nil, strings.NewReader(""), &out, &errOut)
	if code != exitUsageError {
		t.Fatalf("exit %d", code)
	}
	got := lines(t, &out)
	if got[0]["event"] != "error" || got[0]["code"] != "USAGE" {
		t.Fatalf("got %v", got)
	}
}
