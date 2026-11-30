using DnsClient;
using Microsoft.Extensions.Options;

namespace DmarcAnalyzer.Api.Application.Analytics;

/// <summary>The recursive DNS clients every lookup in the app goes through — see <see cref="DnsClientProvider"/>.</summary>
public interface IDnsClientProvider
{
    /// <summary>For record lookups (TXT, MX): 3s timeout, one retry.</summary>
    IDnsQuery Resolver { get; }

    /// <summary>For locating a domain's nameservers before a cache-bypassing lookup: 2s timeout, no retry.</summary>
    IDnsQuery Discovery { get; }
}

/// <summary>
/// Builds the recursive clients once, from <see cref="DnsOptions.Servers"/>: the configured
/// resolvers when set, the host's own otherwise. One place, so the TXT, MX and nameserver
/// lookups cannot end up asking different resolvers — a page where DMARC comes from a public
/// resolver and MX from the host's internal one would disagree with itself.
/// <para>
/// Exposed as <see cref="IDnsQuery"/> rather than <see cref="LookupClient"/> so a different
/// transport can be supplied here without touching the resolvers that use it.
/// </para>
/// </summary>
public sealed class DnsClientProvider : IDnsClientProvider
{
    /// <summary>Builds both clients from the bound options; refuses unparseable server entries.</summary>
    public DnsClientProvider(IOptions<DnsOptions> options, ILogger<DnsClientProvider> logger)
    {
        var servers = DnsOptions.ParseServers(options.Value.Servers, out var invalid);
        if (invalid.Count > 0)
        {
            // DnsOptionsValidator stops startup before this is reached; this guards any
            // host that registers the provider without the validator.
            throw new OptionsValidationException(
                nameof(DnsOptions), typeof(DnsOptions), [DnsOptionsValidator.Describe(invalid)]);
        }

        if (servers.Count > 0)
        {
            logger.LogInformation("DNS lookups use the configured resolvers: {Servers}", string.Join(", ", servers));
        }

        Resolver = Create(servers, TimeSpan.FromSeconds(3), retries: 1);
        Discovery = Create(servers, TimeSpan.FromSeconds(2), retries: 0);
    }

    /// <inheritdoc />
    public IDnsQuery Resolver { get; }

    /// <inheritdoc />
    public IDnsQuery Discovery { get; }

    private static LookupClient Create(IReadOnlyList<System.Net.IPEndPoint> servers, TimeSpan timeout, int retries)
    {
        var options = servers.Count > 0
            ? new LookupClientOptions(servers.Select(s => new NameServer(s)).ToArray())
            : new LookupClientOptions();

        options.Timeout = timeout;
        options.Retries = retries;
        options.UseCache = false; // the resolvers' IMemoryCache is the cache; keep layers single-purpose
        return new LookupClient(options);
    }
}

/// <summary>
/// Refuses to start with a <see cref="DnsOptions.Servers"/> entry that is not an IP address,
/// naming the variable, like the configuration preflight does for a value that does not convert.
/// </summary>
public sealed class DnsOptionsValidator : IValidateOptions<DnsOptions>
{
    /// <inheritdoc />
    public ValidateOptionsResult Validate(string? name, DnsOptions options)
    {
        DnsOptions.ParseServers(options.Servers, out var invalid);
        return invalid.Count == 0 ? ValidateOptionsResult.Success : ValidateOptionsResult.Fail(Describe(invalid));
    }

    internal static string Describe(IReadOnlyList<string> invalid) =>
        $"Dns__Servers contains {string.Join(", ", invalid.Select(v => $"'{v}'"))}, which is not an IP address " +
        "(optionally with a port, e.g. 1.1.1.1 or 10.0.0.53:5353). Hostnames are not accepted.";
}
