// Copyright 2025 Daytona Platforms Inc.
// SPDX-License-Identifier: AGPL-3.0

package proxy

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	common_errors "github.com/daytonaio/common-go/pkg/errors"
	"github.com/daytonaio/common-go/pkg/utils"
	"github.com/gin-gonic/gin"
	log "github.com/sirupsen/logrus"
)

const (
	FileUrlSignatureQueryParam = "signature"
	FileUrlExpiresQueryParam   = "expires"

	fileUrlSignatureV1Prefix = "v1_"
	fileUrlDownloadPath      = "/files/download"
	fileUrlUploadPath        = "/files/upload"
)

// isSignedFileUrlRequest reports whether the request targets a file route with a
// signature query parameter, i.e. should be authenticated by signature instead
// of the regular auth chain.
func isSignedFileUrlRequest(ctx *gin.Context, targetPath string) bool {
	if ctx.Query(FileUrlSignatureQueryParam) == "" {
		return false
	}
	switch ctx.Request.Method {
	case http.MethodGet, http.MethodHead:
		return targetPath == fileUrlDownloadPath
	case http.MethodPost:
		return targetPath == fileUrlUploadPath
	}
	return false
}

// verifySignedFileUrl authenticates a pre-signed file URL request. It returns an
// error when the signature is missing required parameters, expired, or invalid.
// On success the signature parameters are stripped from the forwarded query.
func (p *Proxy) verifySignedFileUrl(ctx *gin.Context, sandboxId string, targetPath string) error {
	filePath := ctx.Query("path")
	if filePath == "" {
		return common_errors.NewBadRequestError(errors.New("path query parameter is required"))
	}

	expiresStr := ctx.Query(FileUrlExpiresQueryParam)
	if expiresStr == "" {
		return common_errors.NewUnauthorizedError(errors.New("expires query parameter is required"))
	}
	expires, err := strconv.ParseInt(expiresStr, 10, 64)
	if err != nil || expires < 0 {
		return common_errors.NewUnauthorizedError(errors.New("invalid expires query parameter"))
	}
	if expires != 0 && time.Now().Unix() > expires {
		return common_errors.NewUnauthorizedError(errors.New("signature is expired"))
	}

	signature := ctx.Query(FileUrlSignatureQueryParam)
	if !strings.HasPrefix(signature, fileUrlSignatureV1Prefix) {
		return common_errors.NewUnauthorizedError(errors.New("unsupported signature scheme"))
	}

	signingKey, err := p.getSandboxSigningKey(ctx.Request.Context(), sandboxId)
	if err != nil {
		return common_errors.NewUnauthorizedError(fmt.Errorf("failed to resolve signing key: %w", err))
	}

	operation := http.MethodGet
	if targetPath == fileUrlUploadPath {
		operation = http.MethodPost
	}

	expected := computeFileUrlSignature(signingKey, operation, filePath, expires)
	if !hmac.Equal([]byte(expected), []byte(signature)) {
		return common_errors.NewUnauthorizedError(errors.New("invalid signature"))
	}

	newQuery := ctx.Request.URL.Query()
	newQuery.Del(FileUrlSignatureQueryParam)
	newQuery.Del(FileUrlExpiresQueryParam)
	ctx.Request.URL.RawQuery = newQuery.Encode()

	return nil
}

// computeFileUrlSignature derives the v1 signature over the canonical string
// "v1:files:{METHOD}:{path}:{expires}" using HMAC-SHA256 with the sandbox signing key.
func computeFileUrlSignature(signingKey string, method string, filePath string, expires int64) string {
	canonical := fmt.Sprintf("v1:files:%s:%s:%d", method, filePath, expires)
	mac := hmac.New(sha256.New, []byte(signingKey))
	mac.Write([]byte(canonical))
	return fileUrlSignatureV1Prefix + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (p *Proxy) getSandboxSigningKey(ctx context.Context, sandboxId string) (string, error) {
	cached, err := p.sandboxSigningKeyCache.Get(ctx, sandboxId)
	if err == nil && cached != nil && *cached != "" {
		return *cached, nil
	}

	var signingKey string
	err = utils.RetryWithExponentialBackoff(ctx, "getSandboxSigningKey", proxyMaxRetries, proxyBaseDelay, proxyMaxDelay, func() error {
		key, res, err := p.apiclient.PreviewAPI.GetSigningKey(context.Background(), sandboxId).Execute()
		if res != nil && res.StatusCode == http.StatusOK {
			signingKey = key
			return nil
		}
		openapiErr := common_errors.ConvertOpenAPIError(err)
		if openapiErr != nil {
			if res != nil && res.StatusCode >= 400 && res.StatusCode < 500 &&
				res.StatusCode != http.StatusRequestTimeout && res.StatusCode != http.StatusTooManyRequests {
				return &utils.NonRetryableError{Err: openapiErr}
			}
			if !common_errors.IsRetryableOpenAPIError(openapiErr) {
				return &utils.NonRetryableError{Err: openapiErr}
			}
			return openapiErr
		}
		return errors.New("failed to fetch sandbox signing key")
	})
	if err != nil {
		return "", err
	}
	if signingKey == "" {
		return "", errors.New("empty sandbox signing key")
	}

	if cacheErr := p.sandboxSigningKeyCache.Set(ctx, sandboxId, signingKey, 10*time.Second); cacheErr != nil {
		log.Errorf("Failed to set sandbox signing key in cache: %v", cacheErr)
	}

	return signingKey, nil
}
