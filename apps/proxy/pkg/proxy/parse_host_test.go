// Copyright 2025 Daytona Platforms Inc.
// SPDX-License-Identifier: AGPL-3.0

package proxy

import (
	"strings"
	"testing"

	"github.com/daytonaio/proxy/cmd/proxy/config"
)

func TestParseHost(t *testing.T) {
	tests := []struct {
		name     string
		host     string
		suffix   string
		wantPort string
		wantID   string
		wantBase string
		wantErr  string
	}{
		{
			name:     "nested host preserves legacy behavior",
			host:     "8080-abc.proxy-daytona.example.com",
			suffix:   "proxy-daytona.example.com",
			wantPort: "8080",
			wantID:   "abc",
			wantBase: "proxy-daytona.example.com",
		},
		{
			name:     "flattened host parses configured suffix",
			host:     "8080-abc-proxy-daytona.example.com",
			suffix:   "proxy-daytona.example.com",
			wantPort: "8080",
			wantID:   "abc",
			wantBase: "proxy-daytona.example.com",
		},
		{
			name:     "flattened host preserves sandbox ID dashes",
			host:     "8080-abc-def-ghi-proxy-daytona.example.com",
			suffix:   "proxy-daytona.example.com",
			wantPort: "8080",
			wantID:   "abc-def-ghi",
			wantBase: "proxy-daytona.example.com",
		},
		{
			name:     "flattened host strips URL port before suffix match",
			host:     "8080-abc-proxy-daytona.example.com:4000",
			suffix:   "proxy-daytona.example.com",
			wantPort: "8080",
			wantID:   "abc",
			wantBase: "proxy-daytona.example.com",
		},
		{
			name:     "empty flattened config falls back to legacy behavior",
			host:     "8080-abc-proxy-daytona.example.com",
			wantPort: "8080",
			wantID:   "abc-proxy-daytona",
			wantBase: "example.com",
		},
		{
			name:    "flattened host rejects invalid port",
			host:    "bad-abc-proxy-daytona.example.com",
			suffix:  "proxy-daytona.example.com",
			wantErr: "invalid port 'bad': must be numeric",
		},
		{
			name:     "wrong suffix falls back to legacy behavior",
			host:     "8080-abc-proxy-daytona.example.com",
			suffix:   "other.example.com",
			wantPort: "8080",
			wantID:   "abc-proxy-daytona",
			wantBase: "example.com",
		},
		{
			name:    "flattened host rejects empty sandbox ID",
			host:    "8080--proxy-daytona.example.com",
			suffix:  "proxy-daytona.example.com",
			wantErr: "invalid flattened host format: sandbox ID is empty",
		},
		{
			name:     "flattened suffix match is case insensitive",
			host:     "8080-abc-PROXY-DAYTONA.EXAMPLE.COM",
			suffix:   "proxy-daytona.example.com",
			wantPort: "8080",
			wantID:   "abc",
			wantBase: "proxy-daytona.example.com",
		},
		{
			name:     "flattened suffix is normalized",
			host:     "8080-abc-proxy-daytona.example.com.",
			suffix:   " .Proxy-Daytona.Example.Com. ",
			wantPort: "8080",
			wantID:   "abc",
			wantBase: "proxy-daytona.example.com",
		},
		{
			name:     "legacy nested host with port preserves base host port",
			host:     "8080-abc.proxy.localhost:4000",
			suffix:   "proxy.localhost",
			wantPort: "8080",
			wantID:   "abc",
			wantBase: "proxy.localhost:4000",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			p := &Proxy{
				config: &config.Config{
					FlattenedPreviewDomainSuffix: tt.suffix,
				},
			}

			gotPort, gotID, gotBase, err := p.parseHost(tt.host)
			if tt.wantErr != "" {
				if err == nil {
					t.Fatalf("expected error containing %q, got nil", tt.wantErr)
				}
				if !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("expected error containing %q, got %q", tt.wantErr, err.Error())
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if gotPort != tt.wantPort || gotID != tt.wantID || gotBase != tt.wantBase {
				t.Fatalf("parseHost(%q) = (%q, %q, %q), want (%q, %q, %q)",
					tt.host, gotPort, gotID, gotBase, tt.wantPort, tt.wantID, tt.wantBase)
			}
		})
	}
}
