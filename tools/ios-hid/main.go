// darkride-ios-hid drives an iPhone's touch screen and buttons through go-ios's
// HID library (CoreDevice's Indigo digitizer), with no WebDriverAgent and no
// signing identity. It needs iOS 27 or later, a developer disk image that
// provides com.apple.coredevice.hid.indigo (Xcode 27's does), and a running
// go-ios tunnel agent (userspace is enough). DarkRide starts one per device and
// talks to it over stdin/stdout; see protocol.go.
//
// Usage: darkride-ios-hid --udid=<udid>
//
// The tunnel agent's address comes from GO_IOS_AGENT_HOST and GO_IOS_AGENT_PORT,
// as for the go-ios CLI.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/danielpaulus/go-ios/ios"
	"github.com/danielpaulus/go-ios/ios/hid"
	"github.com/danielpaulus/go-ios/ios/tunnel"
)

// Version is set at build time (-ldflags "-X main.Version=...").
var Version = "dev"

const indigoService = "com.apple.coredevice.hid.indigo"

// Exit codes DarkRide reads.
const (
	exitOK         = 0
	exitSetup      = 2 // never got ready; the error event says why
	exitLost       = 3 // the device connection broke after ready
	exitUsageError = 64
)

// setupError carries the code of the error event.
type setupError struct {
	code     string
	err      error
	services []string
}

func (e *setupError) Error() string { return e.err.Error() }

// hidServices lists the RSD services whose name mentions hid, so an error can say what the device offers.
func hidServices(all map[string]ios.RsdServiceEntry) []string {
	var out []string
	for name := range all {
		if strings.Contains(strings.ToLower(name), ".hid.") {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out
}

// connect resolves the device through the tunnel agent the way the go-ios CLI does
// (cli_device_resolution.go) and checks the digitizer service is offered.
func connect(udid string) (ios.DeviceEntry, []string, error) {
	device, err := ios.GetDevice(udid)
	if err != nil {
		return ios.DeviceEntry{}, nil, &setupError{code: "DEVICE_NOT_FOUND", err: fmt.Errorf("device %s not found: %w", udid, err)}
	}
	info, err := tunnel.TunnelInfoForDevice(device.Properties.SerialNumber, ios.HttpApiHost(), ios.HttpApiPort())
	if err != nil {
		return ios.DeviceEntry{}, nil, &setupError{code: "NO_TUNNEL", err: fmt.Errorf("no tunnel for %s from the agent at %s:%d: %w", udid, ios.HttpApiHost(), ios.HttpApiPort(), err)}
	}
	device.UserspaceTUN = info.UserspaceTUN
	device.UserspaceTUNPort = info.UserspaceTUNPort
	device.UserspaceTUNHost = ios.HttpApiHost()

	rsd, err := ios.NewWithAddrPortDevice(info.Address, info.RsdPort, device)
	if err != nil {
		return ios.DeviceEntry{}, nil, &setupError{code: "CONNECT_FAILED", err: fmt.Errorf("could not connect to RSD at %s:%d: %w", info.Address, info.RsdPort, err)}
	}
	defer rsd.Close()
	provider, err := rsd.Handshake()
	if err != nil {
		return ios.DeviceEntry{}, nil, &setupError{code: "CONNECT_FAILED", err: fmt.Errorf("RSD handshake failed: %w", err)}
	}
	services := hidServices(provider.GetServices())
	if provider.GetPort(indigoService) == 0 {
		return ios.DeviceEntry{}, services, &setupError{
			code:     "SERVICE_MISSING",
			err:      fmt.Errorf("the device does not offer %s: it needs iOS 27+ and a developer disk image that provides it (Xcode 27's)", indigoService),
			services: services,
		}
	}
	withRsd, err := ios.GetDeviceWithAddress(udid, info.Address, provider)
	if err != nil {
		return ios.DeviceEntry{}, services, &setupError{code: "CONNECT_FAILED", err: err}
	}
	withRsd.UserspaceTUN = device.UserspaceTUN
	withRsd.UserspaceTUNPort = device.UserspaceTUNPort
	withRsd.UserspaceTUNHost = device.UserspaceTUNHost
	return withRsd, services, nil
}

func run(args []string, stdin io.Reader, stdout io.Writer, stderr io.Writer) int {
	fs := flag.NewFlagSet("darkride-ios-hid", flag.ContinueOnError)
	fs.SetOutput(stderr)
	udid := fs.String("udid", os.Getenv("GO_IOS_UDID"), "device UDID")
	showVersion := fs.Bool("version", false, "print the version and exit")
	if err := fs.Parse(args); err != nil {
		return exitUsageError
	}
	if *showVersion {
		fmt.Fprintln(stdout, Version)
		return exitOK
	}
	// stdout carries the protocol only: go-ios logs go to stderr, as JSON.
	ios.SetLogger(slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{Level: slog.LevelInfo})))
	enc := json.NewEncoder(stdout)
	if *udid == "" {
		_ = enc.Encode(Event{Event: "error", Code: "USAGE", Error: "--udid is required"})
		return exitUsageError
	}

	device, services, err := connect(*udid)
	if err == nil {
		var session *hid.DigitizerSession
		session, err = hid.NewDigitizerSession(device, 0)
		if err == nil {
			defer session.Close()
			_ = enc.Encode(Event{Event: "ready", Services: services})
			srv := &Server{
				Digitizer: session,
				OpenButtons: func() (ButtonPresser, error) {
					return hid.NewControls(device)
				},
				Sleep: time.Sleep,
			}
			if serveErr := srv.Serve(stdin, stdout); serveErr != nil {
				var l errLost
				if errors.As(serveErr, &l) {
					return exitLost
				}
				fmt.Fprintln(stderr, serveErr)
			}
			return exitOK
		}
		err = &setupError{code: "CONNECT_FAILED", err: fmt.Errorf("opening the digitizer session: %w", err), services: services}
	}
	var se *setupError
	if !errors.As(err, &se) {
		se = &setupError{code: "CONNECT_FAILED", err: err}
	}
	_ = enc.Encode(Event{Event: "error", Code: se.code, Error: se.Error(), Services: se.services})
	return exitSetup
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}
