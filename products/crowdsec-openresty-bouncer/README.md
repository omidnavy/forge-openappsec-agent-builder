# CrowdSec OpenResty Bouncer 1.2.5

A separate Forge reference artifact for the official CrowdSec OpenResty Lua bouncer, pinned to upstream commit `8a35c8d95f146db0b0abcd71aeeaf87d69503ef2`.

This is **not** the HAProxy SPOA bouncer and is **not** the open-appsec NGINX attachment. It is a Lua integration loaded by OpenResty's Lua NGINX module in the HTTP access phase. It asks CrowdSec LAPI for a decision on an IP and caches the result. The upstream implementation returns HTTP 403 for a matching ban. <https://github.com/crowdsecurity/cs-openresty-bouncer>.

## Exact source pins

| Component | Pin |
|---|---|
| CrowdSec OpenResty Bouncer | 1.2.5, commit `8a35c8d95f146db0b0abcd71aeeaf87d69503ef2` |
| lua-cs-bouncer | tag `v1.0.19`, commit `ec94d512927cf70be865686e4eb928d128189633` |
| lua-resty-http | tag `v0.18.0`, commit `03995ff9a08194d48d446ed2fa099cd6de38fbef` |
| APISIX Runtime | 1.4.3; OpenResty commit `265baf62de60397452f306d61b168ab2c1809d41`; runtime release commit `a582dc4dd467732119f35a05a5ee40b406897b98` |

The bouncer's own repository vendors lua-resty-http under `vendor/`. The build verifies the vendored files against the separately fetched, pinned upstream commit. The Lua bouncer source is fetched by its exact release tag and commit; the upstream Makefile's dynamic clone is deliberately not used.

## Runtime interface

The artifact is a **filesystem overlay**, not a standalone replacement for APISIX Runtime. It contributes:

- Lua modules under `/usr/local/openresty/lualib/`.
- The pinned `resty.http` modules under `/usr/local/openresty/lualib/plugins/crowdsec/`, ahead of any unrelated system copy.
- The bouncer's NGINX HTTP configuration fragment at `/usr/local/openresty/nginx/conf/conf.d/crowdsec_openresty.conf`.
- Ban/CAPTCHA templates under `/var/lib/crowdsec/lua/templates/`.
- A disabled-by-default configuration at `/etc/crowdsec/bouncers/crowdsec-openresty-bouncer.conf`.
- The Debian-snapshot CA trust bundle at `/etc/ssl/certs/ca-certificates.crt`, used by the upstream `lua_ssl_trusted_certificate` directive.

The exact OpenResty Runtime 1.4.3 is used for LuaJIT syntax validation, NGINX configuration validation and a live-mode mock-LAPI integration test. The overlay does not rebuild or modify the OpenResty runtime itself.

The fragment is not auto-included by the artifact. The consuming OpenResty/APISIX HTTP configuration must include it from the `http` context, for example:

```nginx
http {
    include /usr/local/openresty/nginx/conf/conf.d/crowdsec_openresty.conf;
    # remaining HTTP configuration
}
```

The runtime configuration file must be supplied at the path above with `ENABLED=true`, the reachable LAPI URL, and a runtime-managed bouncer API key before the fragment is enabled.

## Configuration and secrets

The shipped config has `ENABLED=false`, an empty `API_URL`, and an empty `API_KEY`. Enable it only after providing the actual CrowdSec LAPI URL and a bouncer credential through a runtime-managed configuration mount or secret.

No `cscli bouncers add` command is executed during the build. No API key, client certificate or private key is generated or embedded. The upstream host installer is not invoked because it mutates host paths and may generate credentials.

The upstream AppSec bridge is present in the Lua source, but `APPSEC_URL` remains empty and AppSec is disabled in this reference profile. This does not package or replace the separate open-appsec NGINX attachment or open-appsec Agent.

## Tests

- Exact Git commit and tag verification for all three source repositories.
- Exact vendored lua-resty-http comparison against upstream v0.18.0.
- LuaJIT bytecode parsing of all installed Lua modules with the APISIX Runtime LuaJIT.
- NGINX configuration validation with the APISIX Runtime NGINX binary.
- Live-mode request integration against a local mock LAPI: clean IP returns HTTP 200; banned IP returns HTTP 403; the mock requires the configured test-only `x-api-key` header.

The mock credential exists only inside the ephemeral test container and is not copied into the artifact. This deterministic LAPI contract test is complemented by the `crowdsec-reference-build` workflow, which retrieves the published APISIX Runtime and bouncer artifacts, combines their runtime filesystems, starts the Forge-built CrowdSec Engine 1.8.3, registers a runtime-generated bouncer credential, inserts a ban decision, and verifies clean/banned HTTP responses through the real LAPI. The Engine and bouncer remain separate artifacts; this is a CI integration test, not a combined product image.

## Outputs

- `artifacts/runtime/`: overlay files to merge into the matching OpenResty runtime filesystem.
- `artifacts/development/`: exact upstream source trees, lock file, tests and source documentation.
- `metadata.json`: source pins, runtime compatibility, interface paths and test results.
- `licenses/`: upstream and third-party license notices.

Forge builds and packages this integration only. APISIX route policy, deployment composition, secret distribution and runtime orchestration remain outside this reference product.
