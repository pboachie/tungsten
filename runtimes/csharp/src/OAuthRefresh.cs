// SPDX-License-Identifier: Apache-2.0
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

namespace Tungsten.Runtime;

public sealed partial class ClientCore
{
    private sealed record OAuthRefreshResult(string? Token, TokenFailure? Failure, OAuthVersion? Committed = null)
    {
        public override string ToString() => "OAuthRefreshResult { .. }";
    }
    private sealed class OAuthRefreshFlight
    {
        internal readonly TaskCompletionSource<OAuthRefreshResult> Result = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
    private readonly Dictionary<(string Scheme, OAuthVersion Version), OAuthRefreshFlight> oauthRefreshes = new();

    internal StoredToken? ReadToken(string scheme)
    {
        var version = OAuthVersionOf(scheme);
        if (!OAuthVersionCurrent(scheme, version)) return null;
        try
        {
            var stored = tokenStore.Get(scheme);
            return stored is not null && stored.AccessToken.Length > 0 && OAuthVersionCurrent(scheme, version) ? stored : null;
        }
        catch (Exception) { return null; }
    }

    internal async Task<(string? Token, string? Problem)> StoredTokenAsync(string scheme, bool force, CancellationToken ct)
    {
        var (token, failure) = await StoredTokenInnerAsync(scheme, force, ct).ConfigureAwait(false);
        return failure is not null ? (null, failure.Message) : (token, null);
    }

    /// <summary>How often one acquisition reads the store again because another caller's refresh committed first.</summary>
    private const int MaxOAuthRereads = 8;

    /// <summary>
    /// No token was handed out yet, so an acquisition that only a refresh of the same login overtook
    /// reads the store again within its time; a logout or a new login refuses it. An explicit refresh
    /// (<paramref name="force"/> without a <paramref name="rejected"/> token) is refused too.
    /// </summary>
    internal async Task<(string? Token, TokenFailure? Failure)> StoredTokenInnerAsync(string scheme, bool force, CancellationToken ct, string? rejected = null)
    {
        var origin = OAuthLoginOf(scheme);
        long started = Stopwatch.GetTimestamp();
        for (int reads = 0; ; reads++)
        {
            var (token, failure, superseded) = await AcquireStoredTokenAsync(scheme, force, rejected, ct).ConfigureAwait(false);
            if (!superseded || (force && rejected is null) || reads == MaxOAuthRereads || Stopwatch.GetElapsedTime(started) >= TokenAttemptTimeout() || OAuthLoginOf(scheme) != origin)
            {
                return (token, failure);
            }
        }
    }

    private async Task<(string? Token, TokenFailure? Failure, bool Superseded)> AcquireStoredTokenAsync(string scheme, bool force, string? rejected, CancellationToken ct)
    {
        if (ct.IsCancellationRequested) return (null, new("OAuth token acquisition was canceled by the caller.", false), false);
        var version = OAuthVersionOf(scheme);
        var stored = ReadToken(scheme);
        if (!OAuthVersionCurrent(scheme, version)) return (null, OAuthSessionChanged(), true);
        if (stored is null) return (null, new($"No OAuth2 token is stored for {scheme}; begin a managed AuthorizationUrl attempt and complete it with its handle, full callback URL and owning session binding.", false), false);
        bool fresh = stored.ExpiresAt is null || stored.ExpiresAt > Now() + ExpirySkewMs;
        if ((fresh && !force) || (rejected is not null && stored.AccessToken != rejected)) return (stored.AccessToken, null, false);
        var key = (scheme, version);
        OAuthRefreshFlight flight;
        bool owner = false;
        lock (oauthLock)
        {
            if (!OAuthActiveLocked(scheme, version.Generation) || OAuthSessionLocked(scheme).Epoch != version.Epoch) return (null, OAuthSessionChanged(), true);
            if (!oauthRefreshes.TryGetValue(key, out flight!))
            {
                if (oauthRefreshes.Count >= OAuthAttemptRules.MaxAttempts) return (null, new("OAuth refresh capacity is exhausted; wait for an owned refresh to settle.", false), false);
                flight = new();
                oauthRefreshes.Add(key, flight);
                owner = true;
            }
        }
        if (owner) _ = RunOAuthRefreshAsync(scheme, version, stored, force, flight);
        OAuthRefreshResult result;
        try { result = await flight.Result.Task.WaitAsync(ct).ConfigureAwait(false); }
        catch (OperationCanceledException) { return (null, new("OAuth token acquisition was canceled by the caller.", false), false); }
        // Only a completed refresh can be superseded; a failed one is final.
        if (result.Failure is not null) return (null, result.Failure, false);
        if (result.Committed is not OAuthVersion committed || !OAuthVersionCurrent(scheme, committed)) return (null, OAuthSessionChanged(), true);
        return (result.Token, null, false);
    }

    private async Task RunOAuthRefreshAsync(string scheme, OAuthVersion version, StoredToken previous, bool force, OAuthRefreshFlight flight)
    {
        OAuthRefreshResult result;
        try { result = await RefreshStoredAsync(scheme, previous, force, version).ConfigureAwait(false); }
        catch (Exception) { result = new(null, new("OAuth token storage or refresh did not complete; authorize again.", false)); }
        lock (oauthLock)
        {
            var key = (scheme, version);
            if (oauthRefreshes.TryGetValue(key, out var current) && ReferenceEquals(current, flight)) oauthRefreshes.Remove(key);
        }
        flight.Result.TrySetResult(result);
    }

    /// <summary>The token to use instead of one the server rejected; null when there is none.</summary>
    internal async Task<string?> RefreshAfterRejectionAsync(string scheme, string rejected, CancellationToken ct)
    {
        var (token, failure) = await StoredTokenInnerAsync(scheme, true, ct, rejected).ConfigureAwait(false);
        return failure is null ? token : null;
    }

    private static bool SameOAuthToken(StoredToken? current, StoredToken previous) =>
        current is not null && current.AccessToken == previous.AccessToken && current.RefreshToken == previous.RefreshToken;

    private async Task<OAuthRefreshResult> RefreshStoredAsync(string scheme, StoredToken previous, bool force, OAuthVersion version)
    {
        if (!OAuthVersionCurrent(scheme, version)) return new(null, OAuthSessionChanged());
        if (tokenStore is not IFencedTokenStore fenced) return new(null, new("OAuth refresh requires an atomic fenced token store.", false));
        var (flow, reason) = CodeFlow(scheme);
        if (flow is null) return new(null, new($"Cannot refresh the OAuth2 token for {scheme}: {reason}.", false));
        var (client, why) = CodeClientOf(scheme);
        if (client is null) return new(null, new($"Cannot refresh the OAuth2 token for {scheme}: {why}.", false));
        if (string.IsNullOrEmpty(previous.RefreshToken))
        {
            var what = "has no refresh token";
            if (!force) what = "expired and has no refresh token";
            return new(null, new($"The OAuth2 token for {scheme} {what}; begin a new managed authorization attempt.", false));
        }
        var url = string.IsNullOrEmpty(flow.RefreshUrl) ? flow.TokenUrl ?? "" : flow.RefreshUrl;
        try { OAuthAttemptRules.Endpoint(url); }
        catch (Exception) { return new(null, new("OAuth refresh requires a valid endpoint without protected query fields.", false)); }
        var fields = new List<(string, string)> { ("grant_type", "refresh_token"), ("refresh_token", previous.RefreshToken) };
        // The job owns its transport deadline and admission until actual settlement, even if all waiters leave.
        var (renewed, failure) = await TokenRequestAsync(scheme, url, client, fields, previous.RefreshToken, CancellationToken.None).ConfigureAwait(false);
        bool CurrentLocked(StoredToken? current) => OAuthActiveLocked(scheme, version.Generation)
            && OAuthSessionLocked(scheme).Epoch == version.Epoch && SameOAuthToken(current, previous);
        if (failure is not null || renewed is null)
        {
            if (failure?.Rejected == true)
                fenced.DeleteIfCurrent(scheme, current =>
                {
                    lock (oauthLock) return CurrentLocked(current) && OAuthMutateLocked(scheme) is not null;
                });
            return new(null, failure ?? new("OAuth refresh returned no token; authorize again.", false));
        }
        ulong? committed = null;
        bool changed = fenced.SetIfCurrent(scheme, renewed, current =>
        {
            lock (oauthLock)
            {
                if (!CurrentLocked(current)) return false;
                committed = OAuthMutateLocked(scheme);
                return committed is not null;
            }
        });
        if (!changed || committed is not ulong epoch || !OAuthVersionCurrent(scheme, new(version.Generation, epoch))) return new(null, OAuthSessionChanged());
        return new(renewed.AccessToken, null, new(version.Generation, epoch));
    }
}
