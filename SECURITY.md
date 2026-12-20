# Security Policy

## Supported Versions

`cross-device-superagent` is currently in early **alpha**. Security fixes are applied to the latest commit on `main` and the latest `0.1.x` release.

| Version | Supported |
| --- | --- |
| `0.1.x` / `main` | Yes |
| Older snapshots | No |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** using GitHub Private Vulnerability Reporting:

1. Open the **Security** tab of `r-earth-or/cross-device-superagent`.
2. Select **Report a vulnerability**.
3. Include a clear description, affected component/version, reproduction steps or proof of concept, and potential impact.

Please do not disclose vulnerabilities in public issues, pull requests, or discussions before a fix is available.

We aim to acknowledge reports within **3 business days** and provide an initial assessment or remediation plan within **7 business days**.

## Threat Model & Security Boundaries

### 1. Center Compromise

The center dispatches tasks to native coding harnesses (Claude Code / Codex) on connected devices. If the center is compromised, an attacker can instruct those harnesses to execute arbitrary commands inside authorized workspaces.

- Deploy the center on a **private LAN or VPN** (e.g., Tailscale / WireGuard); do not expose it directly to the public internet.
- Enable **HTTPS / TLS** (`SUPERAGENT_TLS_*` or a trusted reverse proxy) whenever Workers or browsers connect across untrusted networks.
- Complete the forced **initial password change** immediately after first startup (`initial-password.txt` is written with mode `0600` and deleted after password change).
- Protect `cli-token`, Worker tokens, and stored model API keys inside the center state directory.
- Keep `SUPERAGENT_TRUST_PROXY` disabled unless the center is reachable only through a trusted reverse proxy that overwrites forwarded headers.

### 2. Plugin Supply Chain

Worker plugins execute inside the Worker process with full Worker privileges (access to authorized workspaces, local command execution, and the Worker's center credentials).

- **Official plugins** are pinned to an allowlist bundled with the Worker and must carry valid **npm provenance (SLSA v1)** proving they were built by GitHub Actions in the expected repository.
- **Third-party plugins** are installed only by explicit user action in the console, never auto-updated, and unpacked without running `npm install` or lifecycle scripts. Only install packages from authors you trust.
- Known limitation: the Worker currently trusts the HTTPS npm registry to have verified the Sigstore signature and validates the provenance metadata fields (package name, version, integrity digest, and source repository) rather than re-verifying the Sigstore bundle locally.

### 3. Default Hardening

- Center binds to `127.0.0.1` by default in `compose.yaml`.
- Workers initiate outbound WebSocket connections; edge devices do not need open inbound ports.
- Worker file read, directory listing, and search enforce **authorized workspace + `realpath` confinement** to prevent path traversal and symlink escape.
- Local port forwarding blocks sensitive management ports (SSH, RDP, VNC, WinRM) and strips center auth cookies.
- Set `SUPERAGENT_HARNESS_ONLY=1` on a Worker to disable both file proxy and port forwarding completely.
- Review `SUPERAGENT_AUTO_PLUGINS` / `SUPERAGENT_WORKSPACES`: auto-discovery is enabled by default for convenience; disable it and list explicit `SUPERAGENT_WORKSPACES` if you want stricter workspace scoping.
