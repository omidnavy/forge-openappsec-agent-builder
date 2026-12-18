package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

const (
	defaultConfigFile = "/etc/crowdsec/config.yaml"
	defaultSeedDir    = "/usr/share/crowdsec/defaults/etc/crowdsec"
	crowdsecBinary    = "/usr/local/bin/crowdsec"
	cscliBinary       = "/usr/local/bin/cscli"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "forge-crowdsec-entrypoint:", err)
		os.Exit(1)
	}
}

func run() error {
	args := os.Args[1:]
	configFile := os.Getenv("CONFIG_FILE")
	if configFile == "" {
		configFile = defaultConfigFile
	}

	// Version/help probes do not initialize persistent state.
	if len(args) > 0 && isInfoCommand(args[0]) {
		return execute(crowdsecBinary, args)
	}

	configDir := filepath.Dir(configFile)
	dataDir := os.Getenv("CROWDSEC_DATA_DIR")
	if dataDir == "" {
		dataDir = "/var/lib/crowdsec/data"
	}

	if err := os.MkdirAll(configDir, 0o750); err != nil {
		return fmt.Errorf("create config directory: %w", err)
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return fmt.Errorf("create data directory: %w", err)
	}
	if err := seedMissing(defaultSeedDir, configDir); err != nil {
		return fmt.Errorf("seed default configuration: %w", err)
	}
	if _, err := os.Stat(configFile); err != nil {
		return fmt.Errorf("configuration file %q is unavailable: %w", configFile, err)
	}

	// cscli writes machine credentials to the configured path and registers
	// the local agent directly in the persistent LAPI database. This mirrors
	// CrowdSec's own Docker initialization without embedding a key or DB in
	// the image and without requiring a shell in the runtime.
	credentialsFile := filepath.Join(configDir, "local_api_credentials.yaml")
	info, statErr := os.Stat(credentialsFile)
	needsCredentials := os.IsNotExist(statErr) || (statErr == nil && info.Size() == 0)
	if statErr != nil && !os.IsNotExist(statErr) {
		return fmt.Errorf("inspect local machine credentials: %w", statErr)
	}
	if needsCredentials {
		machineID := os.Getenv("CROWDSEC_MACHINE_ID")
		if machineID == "" {
			machineID = "crowdsec-local"
		}
		cmdArgs := []string{
			"-c", configFile,
			"machines", "add", machineID,
			"--auto", "--force",
			"--url", "http://127.0.0.1:8080",
		}
		cmd := exec.Command(cscliBinary, cmdArgs...)
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		cmd.Env = os.Environ()
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("register local CrowdSec machine with cscli: %w", err)
		}
		if err := os.Chmod(credentialsFile, 0o600); err != nil {
			return fmt.Errorf("secure local machine credentials: %w", err)
		}
	}

	if len(args) > 0 && args[0] == "cscli" {
		return execute(cscliBinary, args[1:])
	}
	if len(args) == 0 {
		args = []string{"-no-capi", "-c", configFile}
	}
	return execute(crowdsecBinary, args)
}

func isInfoCommand(arg string) bool {
	switch arg {
	case "-version", "--version", "-h", "--help":
		return true
	default:
		return false
	}
}

func seedMissing(source, destination string) error {
	return filepath.WalkDir(source, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		if relative == "." {
			return nil
		}
		target := filepath.Join(destination, relative)
		if entry.IsDir() {
			return os.MkdirAll(target, 0o750)
		}
		if !entry.Type().IsRegular() {
			return nil
		}
		if _, err := os.Stat(target); err == nil {
			return nil
		} else if !os.IsNotExist(err) {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o750); err != nil {
			return err
		}
		input, err := os.Open(path)
		if err != nil {
			return err
		}
		defer input.Close()
		output, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
		if err != nil {
			if os.IsExist(err) {
				return nil
			}
			return err
		}
		_, copyErr := io.Copy(output, input)
		closeErr := output.Close()
		if copyErr != nil {
			_ = os.Remove(target)
			return copyErr
		}
		if closeErr != nil {
			_ = os.Remove(target)
			return closeErr
		}
		return nil
	})
}

func execute(binary string, args []string) error {
	argv := append([]string{binary}, args...)
	return syscall.Exec(binary, argv, os.Environ())
}
