// SPDX-License-Identifier: Apache-2.0
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;

namespace Tungsten.Runtime;

/// <summary>What a token store keeps for one scheme. ToString shows no secret.</summary>
public sealed record StoredToken
{
    public string AccessToken { get; init; } = "";
    public string? RefreshToken { get; init; }
    /// <summary>Epoch milliseconds; null when the server gave no lifetime.</summary>
    public long? ExpiresAt { get; init; }
    public string? TokenType { get; init; }
    public string? Scope { get; init; }

    public override string ToString() => "StoredToken { " + Util.Redacted + " }";
}

/// <summary>Holds the tokens of the authorization-code schemes, by scheme name. Implement it to persist tokens.</summary>
public interface ITokenStore
{
    StoredToken? Get(string scheme);

    void Set(string scheme, StoredToken token);

    void Delete(string scheme);
}

/// <summary>
/// Managed token-store capability. Invoke each predicate exactly once against the current
/// token at the final serialized mutation, with no speculation, retry or gap before write/removal.
/// Predicates change a managed session epoch. Return true only for a committed mutation;
/// failed writes must retain the prior token. A predicate followed by a failed commit may
/// conservatively invalidate old refresh work. Direct/low-level writes bypass managed fences.
/// </summary>
public interface IFencedTokenStore : ITokenStore
{
    bool SetIfCurrent(string scheme, StoredToken token, Func<StoredToken?, bool> current);
    bool DeleteIfCurrent(string scheme, Func<StoredToken?, bool> current);
}

/// <summary>The default token store: in memory, per client.</summary>
public sealed class MemoryTokenStore : IFencedTokenStore
{
    private readonly object gate = new();
    private readonly Dictionary<string, StoredToken> tokens = new(StringComparer.Ordinal);

    public StoredToken? Get(string scheme) { lock (gate) return tokens.GetValueOrDefault(scheme); }
    public void Set(string scheme, StoredToken token) { lock (gate) tokens[scheme] = token; }
    public void Delete(string scheme) { lock (gate) tokens.Remove(scheme); }
    public bool SetIfCurrent(string scheme, StoredToken token, Func<StoredToken?, bool> current)
    {
        lock (gate)
        {
            if (!current(tokens.GetValueOrDefault(scheme))) return false;
            tokens[scheme] = token;
            return true;
        }
    }
    public bool DeleteIfCurrent(string scheme, Func<StoredToken?, bool> current)
    {
        lock (gate)
        {
            if (!current(tokens.GetValueOrDefault(scheme))) return false;
            tokens.Remove(scheme);
            return true;
        }
    }
}

/// <summary>A PKCE pair (RFC 7636, S256). The verifier is a secret until the exchange.</summary>
public sealed record Pkce(string Verifier, string Challenge)
{
    /// <summary>Always S256.</summary>
    public const string Method = "S256";

    /// <summary>base64url(SHA-256(ASCII(verifier))).</summary>
    public static string ChallengeOf(string verifier) => Util.Base64Url(SHA256.HashData(Util.Utf8.GetBytes(verifier)));

    /// <summary>A 43 character verifier from 32 random bytes and its challenge.</summary>
    public static Pkce Generate()
    {
        var verifier = Util.Base64Url(Util.RandomBytes(32));
        return new Pkce(verifier, ChallengeOf(verifier));
    }

    /// <summary>Shows the challenge only.</summary>
    public override string ToString() => "Pkce { Challenge = " + Challenge + " }";
}

/// <summary>What ExchangeCode and Refresh report: no secrets.</summary>
public sealed record TokenInfo(string Scheme, long? ExpiresAt, string? Scope, bool Refreshable);

/// <summary>The parameters of <see cref="OAuthFlow.LowLevelAuthorizationUrl"/>.</summary>
public sealed record LowLevelAuthorizationUrlParams
{
    /// <summary>Defaults to the redirect_uri of the scheme's credential.</summary>
    public string? RedirectUri { get; init; }
    /// <summary>Default to the flow's; an empty list sends none.</summary>
    public IReadOnlyList<string>? Scopes { get; init; }
    public string? State { get; init; }
    public string? CodeChallenge { get; init; }
    /// <summary>Extra query parameters, added in key order; they never override the others.</summary>
    public IReadOnlyDictionary<string, string>? Extra { get; init; }
    public override string ToString() => "LowLevelAuthorizationUrlParams { .. }";
}

/// <summary>The parameters of <see cref="OAuthFlow.LowLevelExchangeCodeAsync"/>.</summary>
public sealed record LowLevelExchangeCodeParams
{
    public string Code { get; init; } = "";
    public string? RedirectUri { get; init; }
    public string? CodeVerifier { get; init; }
    public override string ToString() => "LowLevelExchangeCodeParams { .. }";
}

internal sealed record CodeClient(string ClientId, string ClientSecret, string RedirectUri)
{
    public override string ToString() => "CodeClient { .. }";
}

internal sealed record TokenFailure(string Message, bool Rejected);

/// <summary>The OAuth2 helpers of one scheme (authorization code with PKCE), as generated clients expose them. Failures are AUTH_FAILED envelopes.</summary>
public sealed partial class OAuthFlow
{
    private readonly ClientCore core;

    internal OAuthFlow(ClientCore core, string scheme)
    {
        this.core = core;
        Scheme = scheme;
    }

    /// <summary>The scheme the helpers belong to.</summary>
    public string Scheme { get; }

    /// <summary>The tokens' store.</summary>
    public ITokenStore TokenStore => core.TokenStore;

    private string Operation(string helper) => "oauth." + Scheme + "." + helper;

    private static Result<T> Fail<T>(string operation, string remediation) =>
        new Result<T>.Err(new TungstenError(new Diag(operation, Category.AuthFailed).Remedy(remediation).Build()));

    /// <summary>A low-level PKCE utility. Managed AuthorizationUrl generates its own private pair.</summary>
    public Pkce Pkce() => Runtime.Pkce.Generate();

    /// <summary>The URL to send the user to.</summary>
    public Result<string> LowLevelAuthorizationUrl(LowLevelAuthorizationUrlParams p)
    {
        var operation = Operation("authorizationUrl");
        var (flow, reason) = core.CodeFlow(Scheme);
        if (flow is null)
        {
            return Fail<string>(operation, "Cannot build an authorization URL: " + reason + ".");
        }
        var (client, why) = core.CodeClientOf(Scheme);
        if (client is null)
        {
            return Fail<string>(operation, "Cannot build an authorization URL: " + why + ".");
        }
        var redirect = string.IsNullOrEmpty(p.RedirectUri) ? client.RedirectUri : p.RedirectUri;
        if (string.IsNullOrEmpty(redirect))
        {
            return Fail<string>(operation, $"Pass redirect_uri, or set redirect_uri in auth.{Scheme}; the authorization URL needs one.");
        }
        return new Result<string>.Ok(BuildAuthorizationUrl(flow, client.ClientId, redirect, p)) { Meta = ResponseMeta.Local() };
    }

    internal static string BuildAuthorizationUrl(AuthorizationCodeFlow flow, string clientId, string redirect, LowLevelAuthorizationUrlParams p)
    {
        var scope = string.Join(" ", p.Scopes ?? flow.Scopes);
        var fields = new List<(string, string)> { ("response_type", "code"), ("client_id", clientId), ("redirect_uri", redirect) };
        if (scope.Length > 0)
        {
            fields.Add(("scope", scope));
        }
        if (!string.IsNullOrEmpty(p.State))
        {
            fields.Add(("state", p.State));
        }
        if (!string.IsNullOrEmpty(p.CodeChallenge))
        {
            fields.Add(("code_challenge", p.CodeChallenge));
            fields.Add(("code_challenge_method", Runtime.Pkce.Method));
        }
        var reserved = fields.Select(f => f.Item1).ToHashSet(StringComparer.Ordinal);
        foreach (var kv in (p.Extra ?? new Dictionary<string, string>()).OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            if (!reserved.Contains(kv.Key))
            {
                fields.Add((kv.Key, kv.Value));
            }
        }
        var baseUrl = flow.AuthorizationUrl ?? "";
        var sep = "?";
        if (baseUrl.Contains('?', StringComparison.Ordinal))
        {
            sep = baseUrl.EndsWith('?') || baseUrl.EndsWith('&') ? "" : "&";
        }
        return baseUrl + sep + ClientCore.FormBody(fields);
    }

    /// <summary>Trades the code from the redirect for tokens, stored for later calls.</summary>
    public async Task<Result<TokenInfo>> LowLevelExchangeCodeAsync(LowLevelExchangeCodeParams p, CancellationToken cancellationToken = default)
    {
        var operation = Operation("exchangeCode");
        var (flow, reason) = core.CodeFlow(Scheme);
        if (flow is null)
        {
            return Fail<TokenInfo>(operation, "Cannot exchange the code: " + reason + ".");
        }
        var (client, why) = core.CodeClientOf(Scheme);
        if (client is null)
        {
            return Fail<TokenInfo>(operation, "Cannot exchange the code: " + why + ".");
        }
        if (string.IsNullOrEmpty(p.Code))
        {
            return Fail<TokenInfo>(operation, "Pass the authorization code the server redirected back with as code.");
        }
        var redirect = string.IsNullOrEmpty(p.RedirectUri) ? client.RedirectUri : p.RedirectUri;
        if (string.IsNullOrEmpty(redirect))
        {
            return Fail<TokenInfo>(operation, $"Pass redirect_uri, or set redirect_uri in auth.{Scheme}; it must equal the one used for the authorization URL.");
        }
        var fields = new List<(string, string)> { ("grant_type", "authorization_code"), ("code", p.Code), ("redirect_uri", redirect) };
        if (!string.IsNullOrEmpty(p.CodeVerifier))
        {
            fields.Add(("code_verifier", p.CodeVerifier));
        }
        var (stored, failure) = await core.TokenRequestAsync(Scheme, flow.TokenUrl ?? "", client, fields, null, cancellationToken).ConfigureAwait(false);
        if (failure is not null || stored is null)
        {
            return Fail<TokenInfo>(operation, failure?.Message ?? "The OAuth2 token endpoint returned no access_token.");
        }
        core.TokenStore.Set(Scheme, stored);
        return new Result<TokenInfo>.Ok(Info(stored)) { Meta = ResponseMeta.Local() };
    }

    /// <summary>Refreshes the stored token now. Calls refresh on their own when it expires.</summary>
    public async Task<Result<TokenInfo>> RefreshAsync(CancellationToken cancellationToken = default)
    {
        var operation = Operation("refresh");
        var (_, failure) = await core.StoredTokenInnerAsync(Scheme, true, cancellationToken).ConfigureAwait(false);
        if (failure is not null)
        {
            return Fail<TokenInfo>(operation, failure.Message);
        }
        var stored = core.ReadToken(Scheme);
        if (stored is null)
        {
            return Fail<TokenInfo>(operation, "No token is stored for " + Scheme + ".");
        }
        return new Result<TokenInfo>.Ok(Info(stored)) { Meta = ResponseMeta.Local() };
    }

    private TokenInfo Info(StoredToken t) => new(Scheme, t.ExpiresAt, t.Scope, !string.IsNullOrEmpty(t.RefreshToken));
}

public sealed partial class ClientCore
{
    /// <summary>Tokens expiring within this many milliseconds count as expired.</summary>
    public const long ExpirySkewMs = 30000;

    private readonly SemaphoreSlim clientCredentialsLock = new(1, 1);
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, (string Token, long ExpiresAt)> clientCredentialsTokens = new(StringComparer.Ordinal);

    /// <summary>The most decoded bytes a client-credentials token response may have.</summary>
    private const int MaxClientCredentialsResponseBytes = 1_048_576;

    /// <summary>The authorization-code helpers of a scheme.</summary>
    public OAuthFlow OAuth(string scheme) => new(this, scheme);

    internal static string FormBody(IEnumerable<(string K, string V)> fields) =>
        string.Join("&", fields.Select(f => Serialize.PercentEncode(f.K) + "=" + Serialize.PercentEncode(f.V)));

    private static bool IsErrorCode(string code) => code is
        "invalid_request" or "invalid_client" or "invalid_grant" or "unauthorized_client"
        or "unsupported_grant_type" or "invalid_scope" or "server_error" or "temporarily_unavailable";

    internal (AuthorizationCodeFlow? Flow, string Reason) CodeFlow(string scheme)
    {
        foreach (var s in api.Auth)
        {
            if (s.Name != scheme)
            {
                continue;
            }
            if (s.Kind == "oauth2" && s.AuthorizationCode is not null)
            {
                return (s.AuthorizationCode, "");
            }
            return (null, "the scheme " + scheme + " has no authorizationCode flow");
        }
        return (null, "the API descriptor defines no scheme named " + scheme);
    }

    internal (CodeClient? Client, string Reason) CodeClientOf(string scheme)
    {
        var invalid = $"auth.{scheme} must be Credential.Parts with flow \"authorizationCode\", client_id, and optionally client_secret and redirect_uri";
        if (!auth.TryGetValue(scheme, out var cred) || !cred.IsParts)
        {
            return (null, invalid);
        }
        string Value(string snake, string camel) => CredPart(cred.PartValues!, snake, camel, out _) ?? "";
        if (Value("flow", "flow") != "authorizationCode")
        {
            return (null, invalid);
        }
        var id = Value("client_id", "clientId");
        if (id.Length == 0)
        {
            return (null, $"auth.{scheme} needs a client_id");
        }
        return (new CodeClient(id, Value("client_secret", "clientSecret"), Value("redirect_uri", "redirectUri")), "");
    }

    private TimeSpan TokenAttemptTimeout() => timeout < TimeSpan.FromMilliseconds(1) ? TimeSpan.FromMilliseconds(1) : timeout;

    internal async Task<(StoredToken? Token, TokenFailure? Failure)> TokenRequestAsync(string scheme, string url, CodeClient client, List<(string, string)> fields, string? previous, CancellationToken ct)
    {
        if (!OAuthAttemptRules.ValidTokenLimit(maxOAuthTokenResponseBytes)) return (null, new TokenFailure("The OAuth token response limit must be a positive safe integer.", false));
        if (InsecureHttp(url)) return (null, new TokenFailure(InsecureHttpAuth, false));
        var headers = new List<HeaderEntry>
        {
            new("Content-Type", "application/x-www-form-urlencoded", false),
            new("Accept", "application/json", false),
        };
        var all = new List<(string, string)>(fields);
        if (client.ClientSecret.Length > 0)
        {
            var basic = Convert.ToBase64String(Util.Utf8.GetBytes(Serialize.PercentEncode(client.ClientId) + ":" + Serialize.PercentEncode(client.ClientSecret)));
            headers.Add(new HeaderEntry("Authorization", "Basic " + basic, true));
        }
        else
        {
            all.Add(("client_id", client.ClientId));
        }
        var tokenTimeout = TokenAttemptTimeout();
        var tokenStarted = Stopwatch.GetTimestamp();
        TokenFailure? LateTokenResponse() => ct.IsCancellationRequested || Stopwatch.GetElapsedTime(tokenStarted) >= tokenTimeout
            ? new("The OAuth token response was canceled or exceeded its deadline; authorize again.", false) : null;
        var outcome = await Transport.AttemptAsync(http, new AttemptRequest
        {
            Url = url,
            MaxResponseBytes = maxOAuthTokenResponseBytes,
            Method = "POST",
            Headers = headers,
            Body = new Payload { Bytes = Util.Utf8.GetBytes(FormBody(all)) },
            Timeout = tokenTimeout,
        }, ct).ConfigureAwait(false);
        // A custom handler/body may ignore cancellation and settle late. Keep owning
        // that work, but never publish its late success or credential-rejecting error.
        if (LateTokenResponse() is TokenFailure late) return (null, late);
        if (outcome.Kind != OutcomeKind.Response || !outcome.BodyOk)
        {
            return (null, new TokenFailure($"The OAuth2 token endpoint for {scheme} could not be reached; check network access and the token URL.", false));
        }
        var decoded = DecodedBody.Decode(outcome.Body ?? System.Array.Empty<byte>(), outcome.Headers, "application/json");
        if (LateTokenResponse() is TokenFailure decodedLate) return (null, decodedLate);
        if (outcome.Status < 200 || outcome.Status > 299)
        {
            var named = "";
            if (Util.GetPathStr(decoded.Value, decoded.Has, "error", out var e) && Json.TryString(e, out var code) && IsErrorCode(code))
            {
                named = " (" + code + ")";
            }
            return (null, new TokenFailure(
                $"The OAuth2 token endpoint for {scheme} answered HTTP {outcome.Status}{named}; check the code or refresh token, client credentials and redirect URI.",
                // A timeout, an early request or a rate limit says nothing about the grant.
                outcome.Status is >= 400 and < 500 and not (408 or 425 or 429)));
        }
        string StringAt(string path) => Util.GetPathStr(decoded.Value, decoded.Has, path, out var v) && Json.TryString(v, out var s) ? s : "";
        var access = StringAt("access_token");
        if (access.Length == 0)
        {
            return (null, new TokenFailure($"The OAuth2 token endpoint for {scheme} returned no access_token.", false));
        }
        var refresh = StringAt("refresh_token");
        if (refresh.Length == 0)
        {
            refresh = previous ?? "";
        }
        long? expires = null;
        if (Util.GetPathStr(decoded.Value, decoded.Has, "expires_in", out var ein) && Json.TryNumber(ein, out var n) && double.IsFinite(n))
        {
            expires = Now() + (long)(Math.Max(n, 0) * 1000);
        }
        var tokenType = StringAt("token_type");
        var scope = StringAt("scope");
        if (LateTokenResponse() is TokenFailure parsedLate) return (null, parsedLate);
        return (new StoredToken
        {
            AccessToken = access,
            RefreshToken = refresh.Length > 0 ? refresh : null,
            ExpiresAt = expires,
            TokenType = tokenType.Length > 0 ? tokenType : null,
            Scope = scope.Length > 0 ? scope : null,
        }, null);
    }

    /// <summary>Forgets the cached client-credentials token a 401 answered, so the next call fetches one; a newer one stays.</summary>
    private void DropRejectedToken(List<HeaderEntry> sent)
    {
        foreach (var header in sent.Where(h => string.Equals(h.Name, "authorization", StringComparison.OrdinalIgnoreCase)))
        {
            foreach (var cached in clientCredentialsTokens.Where(c => header.Value == "Bearer " + c.Value.Token))
            {
                clientCredentialsTokens.TryRemove(cached);
            }
        }
    }

    /// <summary>Fetches (and caches) an OAuth2 client-credentials token; one request at a time per client.</summary>
    private async Task<(string? Token, string? Problem)> ClientCredentialsTokenAsync(Satisfier s, CancellationToken ct)
    {
        if (InsecureHttp(s.TokenUrl)) return (null, InsecureHttpAuth);
        await clientCredentialsLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            long realNow = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (clientCredentialsTokens.TryGetValue(s.Name, out var cached) && cached.ExpiresAt > realNow + 30000)
            {
                return (cached.Token, null);
            }
            var form = new List<string> { "grant_type=client_credentials" };
            if (s.Scopes.Count > 0)
            {
                form.Add("scope=" + Serialize.FormComponent(string.Join(" ", s.Scopes)));
            }
            var basic = Convert.ToBase64String(Util.Utf8.GetBytes(Serialize.Component(s.ClientId) + ":" + Serialize.Component(s.ClientSecret)));
            var outcome = await Transport.AttemptAsync(http, new AttemptRequest
            {
                Url = s.TokenUrl,
                MaxResponseBytes = MaxClientCredentialsResponseBytes,
                Method = "POST",
                Headers = new List<HeaderEntry>
                {
                    new("Content-Type", "application/x-www-form-urlencoded", false),
                    new("Accept", "application/json", false),
                    new("Authorization", "Basic " + basic, true),
                },
                Body = new Payload { Bytes = Util.Utf8.GetBytes(string.Join("&", form)) },
                Timeout = TokenAttemptTimeout(),
            }, ct).ConfigureAwait(false);
            if (outcome.BodyFailure == "oversized")
            {
                return (null, $"The OAuth2 token endpoint for {s.Name} returned a response larger than {MaxClientCredentialsResponseBytes} bytes.");
            }
            if (outcome.Kind != OutcomeKind.Response || !outcome.BodyOk)
            {
                return (null, $"The OAuth2 token endpoint for {s.Name} could not be reached; check network access and the token URL.");
            }
            if (outcome.Status < 200 || outcome.Status > 299)
            {
                return (null, $"The OAuth2 token endpoint for {s.Name} answered HTTP {outcome.Status}; check client_id, client_secret and scopes.");
            }
            var decoded = DecodedBody.Decode(outcome.Body ?? System.Array.Empty<byte>(), outcome.Headers, "application/json");
            if (!Util.GetPathStr(decoded.Value, decoded.Has, "access_token", out var v) || !Json.TryString(v, out var token) || token.Length == 0)
            {
                return (null, $"The OAuth2 token endpoint for {s.Name} returned no access_token.");
            }
            long lifetime = 3600000;
            if (Util.GetPathStr(decoded.Value, decoded.Has, "expires_in", out var e) && Json.TryNumber(e, out var n) && double.IsFinite(n))
            {
                lifetime = (long)Math.Max(n * 1000, 0);
            }
            clientCredentialsTokens[s.Name] = (token, realNow + lifetime);
            return (token, null);
        }
        finally
        {
            clientCredentialsLock.Release();
        }
    }
}
