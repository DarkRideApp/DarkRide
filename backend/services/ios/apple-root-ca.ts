import { X509Certificate } from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * Apple Root CA (2006–2035). gs.apple.com, Apple's TSS signing server that
 * go-ios asks to personalise the developer disk image on iOS 17+, serves a
 * chain ending at this root. macOS trusts it; the standard Linux and Windows
 * trust stores do not, so on those hosts mounting the developer image fails
 * with "x509: certificate signed by unknown authority". Downloaded from
 * https://www.apple.com/appleca/AppleIncRootCertificate.cer and checked
 * against the root gs.apple.com serves (same SHA-256, below).
 */
export const APPLE_ROOT_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIEuzCCA6OgAwIBAgIBAjANBgkqhkiG9w0BAQUFADBiMQswCQYDVQQGEwJVUzET
MBEGA1UEChMKQXBwbGUgSW5jLjEmMCQGA1UECxMdQXBwbGUgQ2VydGlmaWNhdGlv
biBBdXRob3JpdHkxFjAUBgNVBAMTDUFwcGxlIFJvb3QgQ0EwHhcNMDYwNDI1MjE0
MDM2WhcNMzUwMjA5MjE0MDM2WjBiMQswCQYDVQQGEwJVUzETMBEGA1UEChMKQXBw
bGUgSW5jLjEmMCQGA1UECxMdQXBwbGUgQ2VydGlmaWNhdGlvbiBBdXRob3JpdHkx
FjAUBgNVBAMTDUFwcGxlIFJvb3QgQ0EwggEiMA0GCSqGSIb3DQEBAQUAA4IBDwAw
ggEKAoIBAQDkkakJH5HbHkdQ6wXtXnmELes2oldMVeyLGYne+Uts9QerIjAC6Bg+
+FAJ039BqJj50cpmnCRrEdCju+QbKsMflZ56DKRHi1vUFjczy8QPTc4UadHJGXL1
XQ7Vf1+b8iUDulWPTV0N8WQ1IxVLFVkds5T39pyez1C6wVhQZ48ItCD3y6wsIG9w
tj8BMIy3Q88PnT3zK0koGsj+zrW5DtleHNbLPbU6rfQPDgCSC7EhFi501TwN22IW
q6NxkkdTVcGvL0Gz+PvjcM3mo0xFfh9Ma1CWQYnEdGILEINBhzOKgbEwWOxaBDKM
aLOPHd5lc/9nXmW8Sdh2nzMUZaF3lMktAgMBAAGjggF6MIIBdjAOBgNVHQ8BAf8E
BAMCAQYwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUK9BpR5R2Cf70a40uQKb3
R01/CF4wHwYDVR0jBBgwFoAUK9BpR5R2Cf70a40uQKb3R01/CF4wggERBgNVHSAE
ggEIMIIBBDCCAQAGCSqGSIb3Y2QFATCB8jAqBggrBgEFBQcCARYeaHR0cHM6Ly93
d3cuYXBwbGUuY29tL2FwcGxlY2EvMIHDBggrBgEFBQcCAjCBthqBs1JlbGlhbmNl
IG9uIHRoaXMgY2VydGlmaWNhdGUgYnkgYW55IHBhcnR5IGFzc3VtZXMgYWNjZXB0
YW5jZSBvZiB0aGUgdGhlbiBhcHBsaWNhYmxlIHN0YW5kYXJkIHRlcm1zIGFuZCBj
b25kaXRpb25zIG9mIHVzZSwgY2VydGlmaWNhdGUgcG9saWN5IGFuZCBjZXJ0aWZp
Y2F0aW9uIHByYWN0aWNlIHN0YXRlbWVudHMuMA0GCSqGSIb3DQEBBQUAA4IBAQBc
NplMLXi37Yyb3PN3m/J20ncwT8EfhYOFG5k9RzfyqZtAjizUsZAS2L70c5vu0mQP
y3lPNNiiPvl4/2vIB+x9OYOLUyDTOMSxv5pPCmv/K/xZpwUJfBdAVhEedNO3iyM7
R6PVbyTi69G3cN8PReEnyvFteO3ntRcXqNx+IjXKJdXZD9Zr1KIkIxH3oayPc4Fg
xhtbCS+SsvhESPBgOJ4V9T0mZyCKM2r3DYLP3uujL/lTaltkwGMzd/c6ByxW69oP
IQ7aunMZT7XZNn/Bh1XZp5m5MkL72NVxnn6hUrcbvZNCJBIqxw8dtk2cXmPIS4AX
UKqK1drk/NAJBzewdXUh
-----END CERTIFICATE-----
`;

export const APPLE_ROOT_CA_SHA256 = 'B0:B1:73:0E:CB:C7:FF:45:05:14:2C:49:F1:29:5E:6E:DA:6B:CA:ED:7E:2C:68:C5:BE:91:B5:A1:10:01:F0:24';

/** Go's default certificate directories on Linux (crypto/x509 root_linux.go). */
export const GO_LINUX_CERT_DIRS = ['/etc/ssl/certs', '/etc/pki/tls/certs'];

/** SHA-256 fingerprint of a PEM certificate, colon-separated upper-case hex. */
export function fingerprintSha256(pem: string): string {
  return new X509Certificate(pem).fingerprint256;
}

/** Write the Apple root into `<dir>/AppleRootCA.pem` (once) and return `dir`. */
export function writeAppleRootCaDir(dir: string): string {
  const file = path.join(dir, 'AppleRootCA.pem');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== APPLE_ROOT_CA_PEM) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, APPLE_ROOT_CA_PEM);
  }
  return dir;
}

/**
 * The SSL_CERT_DIR to give go-ios so it also trusts the Apple root, or null
 * where that does not work or is not needed. Go reads SSL_CERT_DIR on Linux
 * (and other Unixes) in place of its default directories, so the defaults, or
 * the caller's own SSL_CERT_DIR, are kept in front. On Windows Go asks the
 * Windows certificate store and ignores SSL_CERT_DIR; macOS already trusts the
 * root.
 */
export function goCertDirEnv(platform: NodeJS.Platform, existing: string | undefined, appleDir: string): string | null {
  if (platform === 'win32' || platform === 'darwin') return null;
  const base = existing && existing.trim() ? existing.split(':').filter(Boolean) : GO_LINUX_CERT_DIRS;
  return [...base.filter((d) => d !== appleDir), appleDir].join(':');
}
