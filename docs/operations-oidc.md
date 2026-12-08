# Run the Operations console behind an OIDC proxy

The console can use an organization’s existing OpenID Connect proxy for a private team pilot. The proxy owns sign-in and the browser session. Daleel verifies the signed ID token on each protected request and maps its exact subject to a named Operations operator. The Operations service applies that operator’s role and records their audit identity.

## Connect the private services

Run the Operations service with its existing [named operator configuration](operations-operators.md). Bind the SvelteKit adapter and Operations service to loopback. Expose only the organization’s HTTPS proxy. Use the same machine or a network namespace that keeps the console and Operations listeners private to their deployment. Start the built SvelteKit adapter with `npm start --prefix demo-ui`. In this mode the fixture walkthrough is unavailable.

Set these variables for the **SvelteKit server** before running the production adapter. The default local mode continues to use the existing local fixture or local operator credential.

| Setting | Value |
| --- | --- |
| `DALEEL_CONSOLE_AUTH_MODE` | `oidc-proxy` |
| `ORIGIN` | Exact public HTTPS origin, such as `https://operations.example.com`. Include a non-default port when required. |
| `HOST` | `127.0.0.1` or `::1`. |
| `DALEEL_OPERATIONS_URL` | Existing loopback Operations origin, such as `http://127.0.0.1:4410`. |
| `DALEEL_CONSOLE_OIDC_ISSUER` | The exact HTTPS issuer from the proxy’s IdP registration. |
| `DALEEL_CONSOLE_OIDC_AUDIENCE` | The dedicated proxy OIDC client ID. Use an audience reserved for this console’s ID tokens. |
| `DALEEL_CONSOLE_OIDC_JWKS_FILE` | Administrator-provisioned public signing keys from that issuer. Use a local JSON JWKS file with 1–16 RSA signing keys and unique key IDs. |
| `DALEEL_CONSOLE_OIDC_OPERATORS_FILE` | Private JSON array mapping verified `subject` values to the matching named Operations `token` values. |

The subject is case-sensitive and belongs to the configured issuer and proxy client. Provision it from the buyer’s IdP administration process. Assign a unique backend token to each subject. Create the mapping in a private directory readable by the SvelteKit service account.

```json
[
  {
    "subject": "exact-subject-from-the-dedicated-oidc-client",
    "token": "<copy-the-existing-named-operations-bearer-here>"
  }
]
```

The verifier requires an RS256 signature from a configured public key, one matching audience, an exact issuer and subject, and a valid issuance and expiry window. An authorized-party claim must match the configured client when present. The accepted lifetime since issuance is one hour with ten seconds of clock tolerance. Access-token profiles and JWT-supplied key references are refused. Use a dedicated issuer/client profile whose ID tokens omit OAuth access-scope claims. The two configuration files are read at startup and each is limited to 64 KiB. Add an upcoming public key before the issuer switches, restart to load it, and remove the old key after its token window. [OpenID Connect ID token validation](https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation) · [JWT validation guidance](https://www.rfc-editor.org/rfc/rfc8725.html#section-3.12)

## Forward the signed assertion

With OAuth2 Proxy as the direct upstream proxy, enable `--pass-authorization-header=true` so it sends the session’s OIDC ID token in `Authorization: Bearer …`. Use `--pass-basic-auth=false` and `--pass-user-headers=false`, and keep header stripping enabled so untrusted request values do not reach the console as proxy assertions. Set `--skip-jwt-bearer-tokens=false`, protect the console routes, and explicitly set `--insecure-oidc-skip-nonce=false`. Enable PKCE with `--code-challenge-method=S256` when the provider supports it. Validate the public host at the proxy and use `--pass-host-header=true` to retain the canonical Host. Preserve the browser’s original Origin header and leave the adapter’s forwarded address and origin reconstruction settings unset. [OAuth2 Proxy header and authentication settings](https://oauth2-proxy.github.io/oauth2-proxy/configuration/overview/) · [SvelteKit adapter-node](https://svelte.dev/docs/kit/adapter-node)

With NGINX `auth_request`, set `--set-authorization-header=true` on OAuth2 Proxy. In the protected NGINX location, run the auth subrequest, capture its response’s `$upstream_http_authorization` with `auth_request_set`, and set the upstream `Authorization` header to that captured response. Strip any incoming Authorization header from the auth subrequest itself when using proxy cookie sessions. An authenticated example using `X-Auth-Request` headers is in the OAuth2 Proxy guide. Daleel only uses the verified ID token and leaves the forwarded user-name headers unused. Keep OAuth start and callback locations separate from the protected app location. [OAuth2 Proxy NGINX guide](https://oauth2-proxy.github.io/oauth2-proxy/configuration/integrations/nginx/) · [NGINX auth subrequests](https://nginx.org/en/docs/http/ngx_http_auth_request_module.html)

Use HTTPS and secure, HTTP-only, site-scoped proxy cookies. Check that the forwarded ID token stays fresh for the full pilot session. OpenID Connect allows a refresh response to omit an ID token, so test the actual issuer and proxy combination. Renew the login when the last forwarded token expires. [OAuth2 Proxy session storage](https://oauth2-proxy.github.io/oauth2-proxy/configuration/session_storage/) · [OpenID Connect refresh behavior](https://openid.net/specs/openid-connect-core-1_0.html#RefreshTokenResponse)

## Verify before opening the pilot

```powershell
npm --prefix demo-ui test
npm --prefix demo-ui run check
npm --prefix demo-ui run build
node --test test/operations-proxy-smoke.mjs
```

The local tests use generated keys and separate mapped operators. The production-adapter smoke test sends asserted requests over a real loopback connection and checks that review and dispatch permissions remain distinct in the backend and its audit trail. In the buyer’s staging proxy, check that signed-in users resolve to distinct named backend operators, their audit entries carry those names, and browser mutations require the configured origin. Confirm the private ports cannot be reached from the proxy’s public interface.

An extended rehearsal uses a locally generated identity provider and a real OAuth2 Proxy 7.15.6 executable. It exercises TLS discovery, an authorization code with PKCE and nonce, secure session cookies, the signed assertion forwarded to SvelteKit, and two-person release enforced by Operations. It requires no external identity account and leaves the system trust store untouched. From the repository root, build both projects as above and point `DALEEL_OIDC_PROXY_BINARY` to your verified OAuth2 Proxy executable. If OpenSSL is outside your PATH, point `DALEEL_TEST_OPENSSL` to it.

```powershell
npm run build
node --test test/operations-oidc-proxy-real.mjs
```

Use the buyer's identity provider and staging proxy configuration for final deployment acceptance. [OAuth2 Proxy 7.15.6 release](https://github.com/oauth2-proxy/oauth2-proxy/releases/tag/v7.15.6) · [Two-person configuration](operations-two-person.md)
